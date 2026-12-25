// SPDX-License-Identifier: AGPL-3.0-only
//go:build race

package main

import (
	"context"
	"log"
	"os"
	"testing"

	et "github.com/easytier/easytier/easytier-go"
	"github.com/easytier/easytier/easytier-go/platform"
)

func TestMain(m *testing.M) {
	// Race instrumentation makes the one-time WASM compile take over a
	// minute. Keep it outside connection deadlines only in race builds.
	ctx := context.Background()
	host, err := et.New(ctx, et.Options{Platform: platform.Services{Sockets: &directSockets{}}})
	if err != nil {
		log.Fatal(err)
	}
	if err := host.Close(ctx); err != nil {
		log.Fatal(err)
	}
	os.Exit(m.Run())
}
