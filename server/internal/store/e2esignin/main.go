// Command e2esignin turns sign-in on or off in the database of an end-to-end test, by SQL, before
// its server runs: the command wants a live one (#60). It is never shipped. Usage: e2esignin on|off, with the owner's URL in E2E_PG_SIGNIN_OWNER_URL.
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
)

func main() {
	if len(os.Args) != 2 || (os.Args[1] != "on" && os.Args[1] != "off") {
		fmt.Fprintln(os.Stderr, "usage: e2esignin on|off")
		os.Exit(2)
	}
	if err := turn(os.Args[1] == "on"); err != nil {
		fmt.Fprintln(os.Stderr, "e2esignin:", err)
		os.Exit(1)
	}
}

func turn(on bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := pgx.Connect(ctx, os.Getenv("E2E_PG_SIGNIN_OWNER_URL"))
	if err != nil {
		return err
	}
	defer func() { _ = c.Close(ctx) }()
	_, err = c.Exec(ctx, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
	return err
}
