package main

// Native (netlink/ioctl) guest network configuration — zero userland deps.
//
// Why: reconfigure_net used to shell out to `ip`. Slim images (debian:12-slim,
// alpine without iproute2, distroless+shell) don't ship it; the builder's
// chroot apt-install is best-effort; the host's copied `ip` (pt-ip) needs a
// newer glibc than the image has; the python fallback needs python. Net
// result, caught live 2026-06-10: templates from such images had NO in-guest
// networking — cold boots couldn't reach the internet and stateful forks
// failed the host's IP verify (failed-start). vsock exec masked all of it.
//
// The agent is the ONE binary guaranteed present in every guest (static,
// CGO_ENABLED=0), so it owns the network natively: RTM_DELADDR/NEWADDR/
// NEWROUTE over NETLINK_ROUTE + SIOCSIFFLAGS for link-up. The `ip` command
// chain remains as a fallback if any netlink step errors.

import (
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

// ── tiny netlink writer ─────────────────────────────────────────────

type nlBuilder struct{ b []byte }

func (n *nlBuilder) hdr(typ, flags uint16) {
	n.b = make([]byte, syscall.NLMSG_HDRLEN)
	binary.LittleEndian.PutUint16(n.b[4:], typ)
	binary.LittleEndian.PutUint16(n.b[6:], flags)
	binary.LittleEndian.PutUint32(n.b[8:], 1) // seq
}

func (n *nlBuilder) raw(p []byte) { n.b = append(n.b, p...) }

func (n *nlBuilder) attr(typ uint16, payload []byte) {
	alen := 4 + len(payload) // rtattr header (len u16 + type u16) is 4 bytes
	a := make([]byte, 4)
	binary.LittleEndian.PutUint16(a[0:], uint16(alen))
	binary.LittleEndian.PutUint16(a[2:], typ)
	n.b = append(n.b, a...)
	n.b = append(n.b, payload...)
	for len(n.b)%syscall.RTA_ALIGNTO != 0 {
		n.b = append(n.b, 0)
	}
}

func (n *nlBuilder) finish() []byte {
	binary.LittleEndian.PutUint32(n.b[0:], uint32(len(n.b)))
	return n.b
}

// nlTalk sends one netlink-route message and waits for the kernel ACK
// (NLMSG_ERROR with code 0). Anything else is an error.
func nlTalk(msg []byte) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW, syscall.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	sa := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}
	if err := syscall.Sendto(fd, msg, 0, sa); err != nil {
		return err
	}
	buf := make([]byte, 4096)
	nr, _, err := syscall.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(buf[:nr])
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.Header.Type == syscall.NLMSG_ERROR {
			code := int32(binary.LittleEndian.Uint32(m.Data[0:4]))
			if code == 0 {
				return nil
			}
			return fmt.Errorf("netlink error %d", code)
		}
	}
	return nil
}

// ── operations ──────────────────────────────────────────────────────

// ifaddrmsg: family, prefixlen, flags, scope (4 × u8) + index (u32)
func ifaddrmsg(family, prefix, scope byte, index uint32) []byte {
	p := make([]byte, 8)
	p[0], p[1], p[2], p[3] = family, prefix, 0, scope
	binary.LittleEndian.PutUint32(p[4:], index)
	return p
}

// addrFlush removes every IPv4 address from the interface (the fork keeps
// the snapshot-baked IP otherwise — duplicate L2 addresses across clones).
func addrFlush(index int) error {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 {
			continue
		}
		if binary.LittleEndian.Uint32(m.Data[4:8]) != uint32(index) {
			continue
		}
		var b nlBuilder
		b.hdr(syscall.RTM_DELADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK)
		b.raw(m.Data) // echo the ifaddrmsg + attrs straight back as the delete
		if err := nlTalk(b.finish()); err != nil {
			return err
		}
	}
	return nil
}

func addrAdd(index int, ip net.IP, prefix int) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	b.raw(ifaddrmsg(syscall.AF_INET, byte(prefix), syscall.RT_SCOPE_UNIVERSE, uint32(index)))
	v4 := ip.To4()
	b.attr(syscall.IFA_LOCAL, v4)
	b.attr(syscall.IFA_ADDRESS, v4)
	return nlTalk(b.finish())
}

func routeReplaceDefault(index int, gw net.IP) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWROUTE, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	// rtmsg: family, dst_len, src_len, tos, table, protocol, scope, type + flags(u32)
	rt := make([]byte, 12)
	rt[0] = syscall.AF_INET
	rt[4] = syscall.RT_TABLE_MAIN
	rt[5] = syscall.RTPROT_BOOT
	rt[6] = syscall.RT_SCOPE_UNIVERSE
	rt[7] = syscall.RTN_UNICAST
	b.raw(rt)
	b.attr(syscall.RTA_GATEWAY, gw.To4())
	oif := make([]byte, 4)
	binary.LittleEndian.PutUint32(oif, uint32(index))
	b.attr(syscall.RTA_OIF, oif)
	return nlTalk(b.finish())
}

// ifUp sets IFF_UP|IFF_RUNNING via ioctl (SIOCSIFFLAGS).
func ifUp(name string) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var ifr [40]byte
	copy(ifr[:16], name)
	// SIOCGIFFLAGS
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	flags := binary.LittleEndian.Uint16(ifr[16:])
	flags |= syscall.IFF_UP | syscall.IFF_RUNNING
	binary.LittleEndian.PutUint16(ifr[16:], flags)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	return nil
}

// ifSetMAC sets the interface hardware address via SIOCSIFHWADDR. The link must
// be DOWN for the kernel to accept the change, so we clear IFF_UP here;
// netconfApply's ifUp brings it back up afterward.
//
// Why this exists: a memory-restored clone keeps the MAC its kernel cached at
// the snapshot's original boot, so EVERY clone of a template restores with the
// SAME baked MAC. On one host bridge, many clones sharing one MAC means the
// bridge/neighbor table can deliver UNICAST to only one of them — the others
// receive broadcast only, so inbound TCP (e.g. the daemon's :8000) never arrives
// and the box looks "stuck" (proven: 4/4 shared-MAC clones stall, 4/4 unique-MAC
// clones healthy). Applying the host-allocated unique newMac per clone removes
// the collision. Restore-only: cold boots already get a unique device MAC.
func ifSetMAC(name string, mac net.HardwareAddr) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var ifr [40]byte
	copy(ifr[:16], name)
	// link DOWN (required before SIOCSIFHWADDR)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCGIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	flags := binary.LittleEndian.Uint16(ifr[16:])
	binary.LittleEndian.PutUint16(ifr[16:], flags&^uint16(syscall.IFF_UP))
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFFLAGS, uintptr(unsafe.Pointer(&ifr))); e != 0 {
		return e
	}
	// ifr_hwaddr = sockaddr{ sa_family=ARPHRD_ETHER(1), sa_data[0:6]=mac }
	var hw [40]byte
	copy(hw[:16], name)
	binary.LittleEndian.PutUint16(hw[16:], 1) // ARPHRD_ETHER
	copy(hw[18:24], mac)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFHWADDR, uintptr(unsafe.Pointer(&hw))); e != 0 {
		return e
	}
	return nil
}

// netconfApply is the full native sequence: set the unique per-clone MAC (restore
// clones share the snapshot's baked MAC otherwise — see ifSetMAC), flush old IPv4
// addrs, add the new one, link up (lo too — harmless if already up), default
// route via gw.
func netconfApply(iface, ipStr string, prefix int, gwStr, macStr string) error {
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		return fmt.Errorf("iface %s: %w", iface, err)
	}
	ip := net.ParseIP(ipStr)
	if ip == nil || ip.To4() == nil {
		return fmt.Errorf("bad ip %q", ipStr)
	}
	if macStr != "" {
		mac, merr := net.ParseMAC(macStr)
		if merr != nil {
			return fmt.Errorf("bad mac %q: %w", macStr, merr)
		}
		// Idempotent: only restamp when it differs, so the host's retried
		// reconfigure_net calls (verifyGuestOnIP re-issues every ~50ms) don't
		// bounce the link each round.
		if ifi.HardwareAddr.String() != mac.String() {
			if err := ifSetMAC(iface, mac); err != nil {
				return fmt.Errorf("set mac: %w", err)
			}
		}
	}
	if err := addrFlush(ifi.Index); err != nil {
		return fmt.Errorf("flush: %w", err)
	}
	if err := addrAdd(ifi.Index, ip, prefix); err != nil {
		return fmt.Errorf("addr add: %w", err)
	}
	_ = ifUp("lo")
	if err := ifUp(iface); err != nil {
		return fmt.Errorf("link up: %w", err)
	}
	if gwStr != "" {
		gw := net.ParseIP(gwStr)
		if gw == nil || gw.To4() == nil {
			return fmt.Errorf("bad gw %q", gwStr)
		}
		if err := routeReplaceDefault(ifi.Index, gw); err != nil {
			return fmt.Errorf("route: %w", err)
		}
	}
	return nil
}

// bootNetconf applies the kernel-cmdline network config (pt_ip / pt_mask /
// pt_gw) at agent startup when eth0 has no IPv4 yet. pt-init tries the
// same with `ip`/pt-ip/python — on images that ship none of those, THIS is
// what brings the network up. Idempotent: skips when an address exists.
func bootNetconf() {
	raw, err := os.ReadFile("/proc/cmdline")
	if err != nil {
		return
	}
	var ip, gw string
	mask := 16
	for _, tok := range strings.Fields(string(raw)) {
		switch {
		case strings.HasPrefix(tok, "pt_ip="):
			ip = strings.TrimPrefix(tok, "pt_ip=")
		case strings.HasPrefix(tok, "pt_gw="):
			gw = strings.TrimPrefix(tok, "pt_gw=")
		case strings.HasPrefix(tok, "pt_mask="):
			fmt.Sscanf(strings.TrimPrefix(tok, "pt_mask="), "%d", &mask)
		}
	}
	if ip == "" {
		return // not a pt cold boot (e.g. memory-restored fork) — nothing to do
	}
	if ifi, err := net.InterfaceByName("eth0"); err == nil {
		if addrs, _ := ifi.Addrs(); len(addrs) > 0 {
			for _, a := range addrs {
				if ipn, ok := a.(*net.IPNet); ok && ipn.IP.To4() != nil {
					return // IPv4 already configured (pt-init's tools worked)
				}
			}
		}
	}
	if err := netconfApply("eth0", ip, mask, gw, ""); err != nil {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot netconf failed: %v\n", err)
	} else {
		fmt.Fprintf(os.Stderr, "[invm-agent] boot netconf applied natively: eth0 %s/%d gw %s\n", ip, mask, gw)
	}
}
