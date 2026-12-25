// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"io"
	"net/http/httptest"
	"testing"
	"time"

	"tailscale.com/net/netns"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func TestLoginURL(t *testing.T) {
	if !loginURL("https://login.tailscale.com/a/abc") {
		t.Fatal("blocked the Tailscale login")
	}
	for _, raw := range []string{"http://login.tailscale.com/a/token", "https://login.tailscale.com.invalid/a/token", "https://example.com@ login.tailscale.com/a/token", "https://login.tailscale.com/other"} {
		if loginURL(raw) {
			t.Fatal("accepted third-party login")
		}
	}
}

// Use the SDK's local control and DERP fixtures. Never log a developer or
// CI machine into a real tailnet or depend on an external Tailscale account.
func TestPrivateTailnet(t *testing.T) {
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	control := &testcontrol.Server{DERPMap: integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"), Logf: logger.Discard}
	control.HTTPTestServer = httptest.NewServer(control)
	t.Cleanup(control.HTTPTestServer.Close)
	// Exercise the same state store and account operations as the browser
	// login flow, using the local control server's automatic approval.
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	state := t.TempDir()
	testAccount := func(login bool) {
		s := newNode(state)
		s.ControlURL = control.HTTPTestServer.URL
		if err := account(ctx, s, login, io.Discard); err != nil {
			t.Fatal(err)
		}
	}
	testAccount(true)
	if configuredTail(state) == nil {
		t.Fatal("missing saved Tailscale state")
	}
	testAccount(false)
	node := func(name string) *tailnet {
		s := newNode(t.TempDir())
		s.ControlURL = control.HTTPTestServer.URL
		s.Hostname = name
		network := &tailnet{server: s}
		t.Cleanup(network.close)
		return network
	}
	a, b := node("sendshuttle-1"), node("sendshuttle-2")
	checkTransport(t, "tailscale", host(t, a), host(t, b), false)
	checkTransport(t, "tailscale", host(t, a), host(t, b), true)
}
