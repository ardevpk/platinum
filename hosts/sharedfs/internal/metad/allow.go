package metad

import (
	"fmt"
	"log"
	"net"
	"net/netip"
	"strings"
)

// DefaultAllow: loopback and private networks only (RFC 1918, CGNAT /
// tailnet, IPv6 ULA). Hosts reach metad over the private network; it is
// never exposed publicly.
//
// TODO(sharedfs): the allow list is the only access control: any allowed
// host may open any volume. Hosts should present a credential the control
// plane issues and metad should check each hello's volume against it.
const DefaultAllow = "127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7"

// ParseAllow parses a comma-separated CIDR (or bare IP) list. "" or "any" = allow all.
func ParseAllow(s string) ([]netip.Prefix, error) {
	s = strings.TrimSpace(s)
	if s == "" || s == "any" {
		return nil, nil
	}
	var out []netip.Prefix
	for _, f := range strings.Split(s, ",") {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if !strings.Contains(f, "/") {
			a, err := netip.ParseAddr(f)
			if err != nil {
				return nil, fmt.Errorf("allow %q: %w", f, err)
			}
			out = append(out, netip.PrefixFrom(a, a.BitLen()))
			continue
		}
		p, err := netip.ParsePrefix(f)
		if err != nil {
			return nil, fmt.Errorf("allow %q: %w", f, err)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

// allowListener closes (and logs) accepted connections whose source is not allowed.
type allowListener struct {
	net.Listener
	allow []netip.Prefix
	name  string
}

func allowed(allow []netip.Prefix, addr net.Addr) bool {
	if len(allow) == 0 {
		return true
	}
	ap, err := netip.ParseAddrPort(addr.String())
	if err != nil {
		return false
	}
	a := ap.Addr().Unmap()
	for _, p := range allow {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

func (l *allowListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if allowed(l.allow, c.RemoteAddr()) {
			return c, nil
		}
		log.Printf("metad %s rejected_source remote=%s", l.name, c.RemoteAddr())
		c.Close()
	}
}

// WrapAllow filters a listener by source address (nil allow = no filtering).
func WrapAllow(ln net.Listener, allow []netip.Prefix, name string) net.Listener {
	if len(allow) == 0 {
		return ln
	}
	return &allowListener{Listener: ln, allow: allow, name: name}
}
