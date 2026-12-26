// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/easytier/easytier/easytier-go/platform/netstd"
	"github.com/pion/ice/v4"
	"github.com/pion/stun/v4"
)

// The existing room supplies rendezvous. Try a nominated UDP pair before
// requesting EasyTier's own assisted hole punching.
type iceInfo struct {
	User       string   `json:"user"`
	Password   string   `json:"password"`
	Candidates []string `json:"candidates"`
}

type iceOptions struct {
	STUN  []string  `json:"stun"`
	Ports [2]uint16 `json:"ports"`
	Bind  string    `json:"bind"`
}

const maxCandidates = 48

func gather(ctx context.Context, cfg iceOptions) (*ice.Agent, *iceInfo, error) {
	urls := make([]*stun.URI, 0, len(cfg.STUN))
	for _, host := range cfg.STUN {
		u, err := stun.ParseURI("stun:" + host)
		if err != nil {
			return nil, nil, err
		}
		urls = append(urls, u)
	}
	types := []ice.CandidateType{ice.CandidateTypeHost}
	if len(urls) > 0 {
		types = append(types, ice.CandidateTypeServerReflexive)
	}
	options := []ice.AgentOption{
		ice.WithNetworkTypes([]ice.NetworkType{ice.NetworkTypeUDP4, ice.NetworkTypeUDP6}),
		ice.WithMulticastDNSMode(ice.MulticastDNSModeDisabled),
		ice.WithCandidateTypes(types),
		ice.WithUrls(urls),
		ice.WithSTUNGatherTimeout(1800 * time.Millisecond),
	}
	if cfg.Bind != "" {
		local := net.ParseIP(cfg.Bind)
		if local == nil {
			return nil, nil, errors.New("invalid bind address")
		}
		if local.IsLoopback() {
			options = append(options, ice.WithIncludeLoopback())
		}
		options = append(options, ice.WithIPFilter(local.Equal))
	}
	if cfg.Ports[0] != 0 {
		options = append(options, ice.WithPortRange(cfg.Ports[0], cfg.Ports[1]))
	}
	agent, err := ice.NewAgentWithOptions(options...)
	if err != nil {
		return nil, nil, err
	}
	info, err := localICE(ctx, agent)
	if err != nil {
		agent.Close()
		return nil, nil, err
	}
	return agent, info, nil
}

func localICE(ctx context.Context, agent *ice.Agent) (*iceInfo, error) {
	done := make(chan struct{})
	if err := agent.OnCandidate(func(c ice.Candidate) {
		if c == nil {
			close(done)
		}
	}); err != nil {
		return nil, err
	}
	if err := agent.GatherCandidates(); err != nil {
		return nil, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-done:
	}
	user, pass, err := agent.GetLocalUserCredentials()
	if err != nil {
		return nil, err
	}
	list, err := agent.GetLocalCandidates()
	if err != nil {
		return nil, err
	}
	info := &iceInfo{User: user, Password: pass}
	for _, c := range list {
		if len(info.Candidates) == maxCandidates {
			break
		}
		info.Candidates = append(info.Candidates, c.Marshal())
	}
	if len(info.Candidates) == 0 {
		return nil, errors.New("no local ICE address")
	}
	return info, nil
}

func addCandidates(agent *ice.Agent, other *iceInfo, loopback bool) error {
	invalid := errors.New("invalid ICE peer")
	if other == nil || len(other.Candidates) == 0 || len(other.Candidates) > maxCandidates ||
		len(other.User) < 4 || len(other.User) > 256 || len(other.Password) < 22 || len(other.Password) > 256 {
		return invalid
	}
	for _, line := range other.Candidates {
		if len(line) > 512 || strings.ContainsAny(line, "\n\r\x00") {
			return invalid
		}
		c, err := ice.UnmarshalCandidate(line)
		if err != nil || (c.Type() != ice.CandidateTypeHost && c.Type() != ice.CandidateTypeServerReflexive) ||
			(c.NetworkType() != ice.NetworkTypeUDP4 && c.NetworkType() != ice.NetworkTypeUDP6) ||
			c.Port() < 1024 || c.Port() > 65535 || c.Component() != 1 {
			return invalid
		}
		ip, err := netip.ParseAddr(c.Address())
		if err != nil || ip.Zone() != "" || !(ip.IsGlobalUnicast() || (loopback && ip.IsLoopback())) {
			return invalid
		}
		if err = agent.AddRemoteCandidate(c); err != nil {
			return err
		}
	}
	return nil
}

func nominate(ctx context.Context, a *ice.Agent, remote *iceInfo, server bool) (net.Conn, error) {
	if server {
		return a.Accept(ctx, remote.User, remote.Password)
	}
	return a.Dial(ctx, remote.User, remote.Password)
}

func (p *peer) connectEasyTier(ctx context.Context, open command, me *identity, exchange func(hello) (hello, error)) (net.Conn, error) {
	agent, info, err := gather(ctx, open.ICE)
	if err != nil {
		return nil, err
	}
	// A successful ICE stream takes ownership of the agent. Release the
	// sockets before starting a second stack, including when setup fails.
	defer func() {
		if agent != nil {
			agent.Close()
		}
	}()
	servers := assistServers(ctx, open, info)
	other, err := exchange(hello{Key: me.key.PublicKey().Bytes(), ICE: info, Assist: len(servers) > 0})
	if err != nil {
		return nil, err
	}
	secret, err := me.networkSecret(p.id, other.Key)
	if err != nil {
		return nil, err
	}
	if err = addCandidates(agent, other.ICE, net.ParseIP(open.ICE.Bind).IsLoopback()); err != nil {
		return nil, err
	}
	var sockets *punchSockets
	if remoteIP, ok := reflexive4(other.ICE); ok && other.Assist && len(servers) > 0 {
		sockets = &punchSockets{udp: netstd.SocketFactory{}, peer: remoteIP, stun: servers, ports: open.ICE.Ports}
	}
	check := ctx
	if sockets != nil {
		var cancel context.CancelFunc
		check, cancel = context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
	}
	conn, err := nominate(check, agent, other.ICE, open.Server)
	name := "ss-" + p.id
	if sockets != nil {
		control := p.roomStream()
		defer control.Close()
		stop := context.AfterFunc(ctx, func() { control.Close() })
		defer stop()
		// Nomination can finish at only one end just before the timeout.
		// Agree on one transport before starting either private stack.
		direct, e := agreePath(control, open.Server, err == nil)
		if e != nil {
			return nil, e
		}
		if !direct {
			agent.Close()
			agent = nil
			if e = p.path("assisting"); e != nil {
				return nil, e
			}
			return assistedLink(ctx, control, open.Server, name, secret, sockets)
		}
	}
	if err != nil {
		return nil, err
	}
	wire, err := easyTier(ctx, conn, open.Server, name, secret)
	if err == nil {
		agent = nil
	}
	return wire, err
}

func assistServers(ctx context.Context, open command, info *iceInfo) []netip.AddrPort {
	// Keep the full ICE window when the user pins an interface or a range
	// too small to hold the listener and EasyTier's concurrent UDP probes.
	lo, hi := open.ICE.Ports[0], open.ICE.Ports[1]
	if !open.Assist || open.ICE.Bind != "" || (lo != 0 && int(hi)-int(lo)+1 < 8) {
		return nil
	}
	if _, ok := reflexive4(info); !ok {
		return nil
	}
	return stunEndpoints(ctx, open.ICE.STUN)
}
