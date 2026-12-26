// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"errors"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"slices"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/easytier/easytier/easytier-go/platform"
	"github.com/pion/ice/v4"
	"github.com/pion/stun/v4"
)

// Only public IPv4 server-reflexive candidates are useful to this UDP path.
var nonPublicV4 = [...]netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func public4(ip netip.Addr) bool {
	if !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, block := range nonPublicV4 {
		if block.Contains(ip) {
			return false
		}
	}
	return true
}

func reflexive4(info *iceInfo) (netip.Addr, bool) {
	if info != nil {
		for _, line := range info.Candidates {
			c, err := ice.UnmarshalCandidate(line)
			if err != nil || c.Type() != ice.CandidateTypeServerReflexive || c.NetworkType() != ice.NetworkTypeUDP4 {
				continue
			}
			ip, err := netip.ParseAddr(c.Address())
			if err == nil && public4(ip) {
				return ip, true
			}
		}
	}
	return netip.Addr{}, false
}

// Resolve only the host's own STUN list. Give the core numeric addresses and
// enforce that exact list on every outgoing socket, including STUN discovery.
func stunEndpoints(ctx context.Context, servers []string) []netip.AddrPort {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	var result []netip.AddrPort
	for _, s := range servers {
		u, err := stun.ParseURI("stun:" + s)
		if err != nil {
			continue
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", u.Host)
		if err != nil {
			continue
		}
		for _, ip := range ips {
			target := netip.AddrPortFrom(ip.Unmap(), uint16(u.Port))
			if public4(target.Addr()) && !slices.Contains(result, target) {
				result = append(result, target)
				break
			}
		}
	}
	return result
}

type punchSockets struct {
	gatewaySockets
	udp           platform.SocketFactory
	peer          netip.Addr
	stun          []netip.AddrPort
	ports         [2]uint16
	requests      atomic.Uint32
	discoveryDone atomic.Bool
}

const maxDiscoveryRequests = 96

func (s *punchSockets) servers() []string {
	servers := make([]string, len(s.stun))
	for i, addr := range s.stun {
		servers[i] = addr.String()
	}
	return servers
}

func (s *punchSockets) BindUDP(ctx context.Context, o platform.UDPBindOptions) (net.PacketConn, error) {
	switch o.Purpose {
	case platform.UDPBindDirect, platform.UDPBindPortBoundListener, platform.UDPBindHolePunchControl, platform.UDPBindHolePunchCandidate, platform.UDPBindSTUNProbe:
	default:
		return nil, os.ErrPermission
	}
	if o.OnlyV6 || o.Context.IPVersion == platform.IPVersionV6 || (o.LocalAddr != nil && o.LocalAddr.Port != 0) {
		return nil, os.ErrPermission
	}
	o.LocalAddr = &net.UDPAddr{IP: net.IPv4zero}
	low, high := int(s.ports[0]), int(s.ports[1])
	if high < low {
		return nil, errProtocol
	}
	count := high - low + 1
	first := rand.IntN(count)
	for i := range min(count, 16) {
		o.LocalAddr.Port = low + (first+i)%count
		conn, err := s.udp.BindUDP(ctx, o)
		if errors.Is(err, syscall.EADDRINUSE) {
			continue
		}
		if err != nil {
			return nil, err
		}
		return &punchPacket{PacketConn: conn, policy: s}, nil
	}
	return nil, syscall.EADDRINUSE
}

type punchPacket struct {
	net.PacketConn
	policy *punchSockets
	// The SDK reuses a punch socket for file traffic. Bound the discovery
	// burst on each such socket independently of the whole session's limit.
	probes atomic.Uint32
}

func (c *punchPacket) WriteTo(data []byte, addr net.Addr) (int, error) {
	dst := addr.(*net.UDPAddr).AddrPort()
	dst = netip.AddrPortFrom(dst.Addr().Unmap(), dst.Port())
	p := c.policy
	if slices.Contains(p.stun, dst) {
		if !stun.IsMessage(data) {
			return 0, os.ErrPermission
		}
		// Drop redundant discovery datagrams locally. An error here would be
		// latched by the SDK's reactor, disabling all subsequent peer writes
		// on this socket. Real I/O errors and policy violations still fail.
		if p.discoveryDone.Load() || c.probes.Add(1) > uint32(6*len(p.stun)) || p.requests.Add(1) > maxDiscoveryRequests {
			return len(data), nil
		}
	} else if dst.Addr() != p.peer || dst.Port() < 1024 {
		return 0, os.ErrPermission
	}
	return c.PacketConn.WriteTo(data, addr)
}
