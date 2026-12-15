package sshclient

import (
	"arcssh/internal/model"
	"context"
	"net"
	"time"

	"golang.org/x/crypto/ssh"
)

func (d *Dialer) ProbeTCP(ctx context.Context, target model.HostConfig) (time.Duration, error) {
	chain, err := d.chain(target)
	if err != nil {
		return 0, err
	}
	result := &Connection{}
	defer result.Close()
	var hop *ssh.Client
	for i := len(chain) - 1; i > 0; i-- {
		hop, _, err = d.dial(ctx, chain[i], hop, trustExisting, result, false)
		if err != nil {
			return 0, err
		}
		result.jumps = append(result.jumps, hop)
	}
	dial := (&net.Dialer{}).DialContext
	if hop != nil {
		dial = hop.DialContext
	}
	start := time.Now()
	conn, err := dialThrough(ctx, dial, Address(target), target.Proxy, result.rootConn)
	if err != nil {
		return 0, err
	}
	conn.Close()
	return time.Since(start), nil
}
