// SPDX-License-Identifier: AGPL-3.0-only
package main

import (
	"context"
	"io"
	"net"
	"testing"
	"time"
)

func TestRestrictedEasyTier(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 22*time.Second)
	defer cancel()
	cfg := iceOptions{Bind: "127.0.0.1"}
	left, leftInfo, err := gather(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer left.Close()
	right, rightInfo, err := gather(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer right.Close()
	type attempt struct {
		conn net.Conn
		err  error
	}
	results := make(chan attempt, 2)
	for _, server := range []bool{true, false} {
		go func() {
			local, remote := left, rightInfo
			if !server {
				local, remote = right, leftInfo
			}
			c, err := directLink(ctx, local, remote, server, true)
			if err != nil {
				results <- attempt{nil, err}
				return
			}
			conn, err := easyTier(ctx, c, server, "ss-test", "test-only-secret")
			results <- attempt{conn, err}
		}()
	}
	var sockets []net.Conn
	for range 2 {
		r := <-results
		if r.err != nil {
			t.Fatalf("open: %v", r.err)
		}
		sockets = append(sockets, r.conn)
		defer r.conn.Close()
	}
	t.Log("ready")
	for i := range 2 {
		conn := sockets[i]
		conn.SetDeadline(time.Now().Add(4 * time.Second))
		if _, err := conn.Write([]byte("testroute")); err != nil {
			t.Fatal(err)
		}
		data := make([]byte, 9)
		sockets[1-i].SetDeadline(time.Now().Add(4 * time.Second))
		if _, err := io.ReadFull(sockets[1-i], data); err != nil || string(data) != "testroute" {
			t.Fatalf("read: %s %v", data, err)
		}
	}
}
