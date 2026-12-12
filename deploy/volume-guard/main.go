// Static entrypoint for opt-in encrypted volumes, including shell-less images.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

func fail() {
	fmt.Fprintln(os.Stderr, "PICKET encrypted storage is unavailable or invalid; application entrypoint blocked")
	os.Exit(78)
}

func main() {
	expected := os.Getenv("PICKET_VOLUME_STORAGE_ID")
	if len(expected) != 32 || len(os.Args) < 2 {
		fail()
	}
	file, err := os.Open("/run/picket-encrypted-storage-ready/storage-id")
	if err != nil {
		fail()
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64 {
		fail()
	}
	content, err := io.ReadAll(io.LimitReader(file, 64))
	file.Close()
	if err != nil || strings.TrimSpace(string(content)) != expected {
		fail()
	}
	path, err := exec.LookPath(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "PICKET original entrypoint unavailable")
		os.Exit(78)
	}
	if err = syscall.Exec(path, os.Args[1:], os.Environ()); err != nil {
		fmt.Fprintln(os.Stderr, "PICKET original entrypoint could not start")
		os.Exit(78)
	}
}
