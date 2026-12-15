//go:build !windows

package main

func checkAsyncPreemptHooks() bool { return false }
