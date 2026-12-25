// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/stun/v4"
)

// The existing room supplies rendezvous. EasyTier gets a single nominated UDP
// pair, never credentials for a public network or unrestricted host sockets.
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

func directLink(ctx context.Context, a *ice.Agent, remote *iceInfo, server, loopback bool) (net.Conn, error) {
	if err := addCandidates(a, remote, loopback); err != nil {
		return nil, err
	}
	if server {
		return a.Accept(ctx, remote.User, remote.Password)
	}
	return a.Dial(ctx, remote.User, remote.Password)
}
