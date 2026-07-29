// Test fixtures for orgSecrets/sealing.test.ts — DISPOSABLE, generated once
// with `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256` to mirror
// exactly what infra/scripts/setup-vsock-rpc.sh puts on a real host. The private
// keys here are throwaway test material and authorize nothing: they are not in
// any CA bundle, on any host, or in any env. Embedded rather than shelled out to
// openssl at test time so the suite is hermetic and does not depend on a system
// binary's flags.
//
//   hostA    CA:TRUE,  SAN IP:10.0.0.1, IP:127.0.0.1   — the legitimate anchor
//   hostB    CA:TRUE,  SAN IP:10.0.0.2, IP:127.0.0.1   — another host in the fleet
//   loopOnly CA:TRUE,  SAN IP:127.0.0.1                — the loopback-only anchor
//                                                        that would otherwise match
//                                                        EVERY host
//   notCa    CA:FALSE, SAN IP:10.0.0.1, IP:127.0.0.1   — not a pinned anchor shape

export const hostA_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATKgAwIBAgIUDpPnGs45LthuVxiKfG0jDtbyJmIwCgYIKoZIzj0EAwIw
EDEOMAwGA1UEAwwFaG9zdEEwHhcNMjYwNzI5MTgyMDQxWhcNMjgxMDMxMTgyMDQx
WjAQMQ4wDAYDVQQDDAVob3N0QTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABKO1
TSVdE3eD3czcotUumPKHoK/dxkVhVHwSL+KxzGFJZQjJt/mEHAZWQwlEk1VCH7d9
2gDHwZlUBwhEBdua5OCjajBoMB0GA1UdDgQWBBS6k4YAYVEStffFx0R5X+yTcfK2
0jAfBgNVHSMEGDAWgBS6k4YAYVEStffFx0R5X+yTcfK20jAPBgNVHRMBAf8EBTAD
AQH/MBUGA1UdEQQOMAyHBAoAAAGHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIhAJH3
E3rM9wIqm1IP2pZhzZSFPIXzFtdPvgsh8ReUE2xiAiBvZynYVcprNuRLyBMhQjEL
S6pDUT/c6Y9x/SGGEemHjw==
-----END CERTIFICATE-----
`;

export const hostA_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgV1o3cP7NRAehRZwJ
XVOqHDgGc4ywKVjp1kB+kSp37gGhRANCAASjtU0lXRN3g93M3KLVLpjyh6Cv3cZF
YVR8Ei/iscxhSWUIybf5hBwGVkMJRJNVQh+3fdoAx8GZVAcIRAXbmuTg
-----END PRIVATE KEY-----
`;

export const hostB_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATKgAwIBAgIUGZRLfzcfUoatLJVU4yp1tpGONmEwCgYIKoZIzj0EAwIw
EDEOMAwGA1UEAwwFaG9zdEIwHhcNMjYwNzI5MTgyMDQxWhcNMjgxMDMxMTgyMDQx
WjAQMQ4wDAYDVQQDDAVob3N0QjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJvZ
V0ww8c6qmDMc8XLiR1mKzn7t7tHIoEz4kqwfFV4daJuoYSCTF2xXJDzTGsBeU5Hl
qw5YIHwnPZcCc+aGvlOjajBoMB0GA1UdDgQWBBQEIQR0Kva0vcNbcKF6eTMdpJfp
iDAfBgNVHSMEGDAWgBQEIQR0Kva0vcNbcKF6eTMdpJfpiDAPBgNVHRMBAf8EBTAD
AQH/MBUGA1UdEQQOMAyHBAoAAAKHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIhAOke
lfAdXti2ItGp1OwDYiMemyDF0LczdgnjXSYALea+AiA7cP1G4OsfI1cr/J+F83Mq
8+BqjTkU4M814Jrxu3n5+A==
-----END CERTIFICATE-----
`;

export const hostB_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgokAWV3tGj3Xnt5Oq
8Cp59z1jtpRH+2uEZx7YPDm49fihRANCAASb2VdMMPHOqpgzHPFy4kdZis5+7e7R
yKBM+JKsHxVeHWibqGEgkxdsVyQ80xrAXlOR5asOWCB8Jz2XAnPmhr5T
-----END PRIVATE KEY-----
`;

export const loopOnly_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATKgAwIBAgIUQ9XWwcz/iz877xILJFhKQ/s3+aUwCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIbG9vcE9ubHkwHhcNMjYwNzI5MTgyMDQxWhcNMjgxMDMxMTgy
MDQxWjATMREwDwYDVQQDDAhsb29wT25seTBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABEpx0Pn9bWGVt8i3+TE9vGG1+LuxXDwYB7PshJUrhhyr2Zt4gJS//7pnJif0
oP1uB+9pOIZwuUD+ycY6FBOush+jZDBiMB0GA1UdDgQWBBRL1zPZh0nhUe2eYOv2
bna/0ivkGjAfBgNVHSMEGDAWgBRL1zPZh0nhUe2eYOv2bna/0ivkGjAPBgNVHRMB
Af8EBTADAQH/MA8GA1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgXwYb
WH0qSnuBAKFKHAn2IFzfLOVOVJyXiXmK983BNsECIQDwh+jREtEhN8X4KK2MRBxl
bmWV25YGMZIZZMPko9R1Jg==
-----END CERTIFICATE-----
`;

export const loopOnly_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgMdGfnz0mRtOzzp6d
s0Om5/U+NvY6mSJ9Xp+NhTGe6sqhRANCAARKcdD5/W1hlbfIt/kxPbxhtfi7sVw8
GAez7ISVK4Ycq9mbeICUv/+6ZyYn9KD9bgfvaTiGcLlA/snGOhQTrrIf
-----END PRIVATE KEY-----
`;

export const notCa_CERT = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS+gAwIBAgIUJ1vl8YAPqa46HSSCcq9Jq5oOpRIwCgYIKoZIzj0EAwIw
EDEOMAwGA1UEAwwFbm90Q2EwHhcNMjYwNzI5MTgyMDQxWhcNMjgxMDMxMTgyMDQx
WjAQMQ4wDAYDVQQDDAVub3RDYTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABCyS
mc+XoYngHGwQ39y4uxZbmp7oboVqQQywQ1WfQ5DF6i7S6hzKNouvtaAvqYoshkTK
VF7VEETzlCZLCutsBEujZzBlMB0GA1UdDgQWBBQXjidLhziGuWUTx9IZGrSUqZK+
qzAfBgNVHSMEGDAWgBQXjidLhziGuWUTx9IZGrSUqZK+qzAMBgNVHRMBAf8EAjAA
MBUGA1UdEQQOMAyHBAoAAAGHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIhALU95Lcj
cL2vF3vFLWMjHjEExWxEa+1KrYz75zJSC9HSAiAEt9VYzKHBCE2X3lVipJSTmbt3
N0zlWe6+k8eXbig7Ig==
-----END CERTIFICATE-----
`;

export const notCa_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg1zrHMGtyGbe8cMQ6
ZM14VbIdX9wqzkudWn/1fv7j9i+hRANCAAQskpnPl6GJ4BxsEN/cuLsWW5qe6G6F
akEMsENVn0OQxeou0uocyjaLr7WgL6mKLIZEylRe1RBE85QmSwrrbARL
-----END PRIVATE KEY-----
`;

