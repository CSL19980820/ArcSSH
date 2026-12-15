package tunnel

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
)

const (
	socks5Version        = 0x05
	socks5MethodNoAuth   = 0x00
	socks5MethodNoAccept = 0xFF
	socks5CmdConnect     = 0x01
	socks5AtypIPv4       = 0x01
	socks5AtypDomain     = 0x03
	socks5AtypIPv6       = 0x04

	socks5RepSuccess            = 0x00
	socks5RepGeneralFailure     = 0x01
	socks5RepNetUnreachable     = 0x03
	socks5RepHostUnreachable    = 0x04
	socks5RepConnRefused        = 0x05
	socks5RepCmdNotSupported    = 0x07
	socks5RepAddrNotSupported   = 0x08
)

// handleSocks5Conn completes an RFC 1928 no-auth SOCKS5 CONNECT handshake and
// returns the dialed remote connection alongside target address.
func handleSocks5Conn(client net.Conn, dialRemote func(network, addr string) (net.Conn, error)) (net.Conn, string, error) {
	header := make([]byte, 2)
	if _, err := io.ReadFull(client, header); err != nil {
		return nil, "", fmt.Errorf("socks5 greeting: %w", err)
	}
	if header[0] != socks5Version {
		return nil, "", fmt.Errorf("unsupported socks version %d", header[0])
	}
	nMethods := int(header[1])
	methods := make([]byte, nMethods)
	if _, err := io.ReadFull(client, methods); err != nil {
		return nil, "", fmt.Errorf("socks5 methods: %w", err)
	}
	hasNoAuth := false
	for _, m := range methods {
		if m == socks5MethodNoAuth {
			hasNoAuth = true
			break
		}
	}
	if !hasNoAuth {
		_, _ = client.Write([]byte{socks5Version, socks5MethodNoAccept})
		return nil, "", errors.New("socks5 client does not support no-auth")
	}
	if _, err := client.Write([]byte{socks5Version, socks5MethodNoAuth}); err != nil {
		return nil, "", err
	}

	req := make([]byte, 4)
	if _, err := io.ReadFull(client, req); err != nil {
		return nil, "", fmt.Errorf("socks5 request: %w", err)
	}
	if req[0] != socks5Version {
		return nil, "", fmt.Errorf("invalid socks5 request version %d", req[0])
	}
	if req[1] != socks5CmdConnect {
		_ = writeSocks5Reply(client, socks5RepCmdNotSupported, nil)
		return nil, "", fmt.Errorf("unsupported socks5 command %d", req[1])
	}

	var host string
	switch req[3] {
	case socks5AtypIPv4:
		ip := make([]byte, 4)
		if _, err := io.ReadFull(client, ip); err != nil {
			return nil, "", err
		}
		host = net.IP(ip).String()
	case socks5AtypIPv6:
		ip := make([]byte, 16)
		if _, err := io.ReadFull(client, ip); err != nil {
			return nil, "", err
		}
		host = net.IP(ip).String()
	case socks5AtypDomain:
		lenBuf := make([]byte, 1)
		if _, err := io.ReadFull(client, lenBuf); err != nil {
			return nil, "", err
		}
		dom := make([]byte, int(lenBuf[0]))
		if _, err := io.ReadFull(client, dom); err != nil {
			return nil, "", err
		}
		host = string(dom)
	default:
		_ = writeSocks5Reply(client, socks5RepAddrNotSupported, nil)
		return nil, "", fmt.Errorf("unsupported socks5 address type %d", req[3])
	}

	portBuf := make([]byte, 2)
	if _, err := io.ReadFull(client, portBuf); err != nil {
		return nil, "", err
	}
	port := int(binary.BigEndian.Uint16(portBuf))
	target := net.JoinHostPort(host, strconv.Itoa(port))

	remote, err := dialRemote("tcp", target)
	if err != nil {
		_ = writeSocks5Reply(client, classifySocks5Error(err), nil)
		return nil, target, err
	}
	if err := writeSocks5Reply(client, socks5RepSuccess, remote.LocalAddr()); err != nil {
		_ = remote.Close()
		return nil, target, err
	}
	return remote, target, nil
}

func classifySocks5Error(err error) byte {
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "refused"):
		return socks5RepConnRefused
	case strings.Contains(msg, "unreachable"):
		return socks5RepHostUnreachable
	case strings.Contains(msg, "network"):
		return socks5RepNetUnreachable
	default:
		return socks5RepGeneralFailure
	}
}

func writeSocks5Reply(w io.Writer, rep byte, bindAddr net.Addr) error {
	resp := make([]byte, 0, 22)
	resp = append(resp, socks5Version, rep, 0x00)
	var ip net.IP
	var port uint16
	if tcpAddr, ok := bindAddr.(*net.TCPAddr); ok && tcpAddr != nil {
		ip = tcpAddr.IP
		port = uint16(tcpAddr.Port)
	}
	if v4 := ip.To4(); v4 != nil {
		resp = append(resp, socks5AtypIPv4)
		resp = append(resp, v4...)
	} else if v6 := ip.To16(); v6 != nil {
		resp = append(resp, socks5AtypIPv6)
		resp = append(resp, v6...)
	} else {
		resp = append(resp, socks5AtypIPv4, 0, 0, 0, 0)
	}
	var pbuf [2]byte
	binary.BigEndian.PutUint16(pbuf[:], port)
	resp = append(resp, pbuf[:]...)
	_, err := w.Write(resp)
	return err
}
