package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func accessStore(t *testing.T) (*Store, *Site, *Site) {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	one := &Site{Name: "One", Timezone: "UTC", SaltInterval: "day", Settings: DefaultSettings()}
	two := &Site{Name: "Two", Timezone: "UTC", SaltInterval: "day", Settings: DefaultSettings()}
	for _, s := range []*Site{one, two} {
		if err := st.CreateSite(s); err != nil {
			t.Fatal(err)
		}
	}
	return st, one, two
}

func session(t *testing.T, st *Store, username string) *AuthSession {
	t.Helper()
	u, err := st.UserByName(username)
	if err != nil || u == nil {
		t.Fatalf("user %q: %v", username, err)
	}
	token := []byte("token-of-" + username)
	st.DeleteAuthSession(token)
	if err := st.CreateAuthSession(token, u.ID, "csrf", time.Hour); err != nil {
		t.Fatal(err)
	}
	a, err := st.AuthSession(token)
	if err != nil || a == nil {
		t.Fatalf("session of %q: %v", username, err)
	}
	return a
}

func TestFirstUserBecomesAdministrator(t *testing.T) {
	st, one, _ := accessStore(t)
	if made, err := st.UpsertUser("first", "h"); err != nil || !made {
		t.Fatalf("first user: made administrator = %v, err %v", made, err)
	}
	if made, err := st.UpsertUser("second", "h"); err != nil || made {
		t.Fatalf("second user: made administrator = %v, err %v", made, err)
	}
	// Saving a new password changes nothing about what a user may see.
	if made, _ := st.UpsertUser("second", "h2"); made {
		t.Error("a password reset made an ordinary user an administrator")
	}
	if got := session(t, st, "first").Level(one.ID); got != LevelAdmin {
		t.Errorf("first user's level = %q, want admin", got)
	}
	if got := session(t, st, "second").Level(one.ID); got != "" {
		t.Errorf("second user's level = %q, want none", got)
	}
}

func TestGrantAndRevoke(t *testing.T) {
	st, one, two := accessStore(t)
	st.UpsertUser("boss", "h")
	st.UpsertUser("ann", "h")

	if err := st.GrantSite("ann", one.ID, LevelViewer); err != nil {
		t.Fatal(err)
	}
	a := session(t, st, "ann")
	if a.Level(one.ID) != LevelViewer || a.Level(two.ID) != "" {
		t.Errorf("levels = %q, %q; want viewer and none", a.Level(one.ID), a.Level(two.ID))
	}
	// A second grant for the same site replaces the first.
	if err := st.GrantSite("ann", one.ID, LevelManager); err != nil {
		t.Fatal(err)
	}
	if got := session(t, st, "ann").Level(one.ID); got != LevelManager {
		t.Errorf("level after a second grant = %q, want manager", got)
	}

	for name, err := range map[string]error{
		"a level that does not exist": st.GrantSite("ann", one.ID, "owner"),
		"administrator as a level":    st.GrantSite("ann", one.ID, LevelAdmin),
		"a site that does not exist":  st.GrantSite("ann", 999, LevelViewer),
	} {
		if err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	if err := st.GrantSite("nobody", one.ID, LevelViewer); !errors.Is(err, ErrNoUser) {
		t.Errorf("grant to a missing user: %v, want ErrNoUser", err)
	}

	users, err := st.Users()
	if err != nil {
		t.Fatal(err)
	}
	want := []UserAccess{{Username: "ann", Grants: []Grant{{one.ID, LevelManager}}}, {Username: "boss", Admin: true}}
	if !reflect.DeepEqual(users, want) {
		t.Errorf("users = %+v, want %+v", users, want)
	}

	if had, err := st.RevokeSite("ann", one.ID); err != nil || !had {
		t.Errorf("revoke: had = %v, err %v", had, err)
	}
	if had, _ := st.RevokeSite("ann", one.ID); had {
		t.Error("a second revoke found something to take")
	}
	if got := session(t, st, "ann").Level(one.ID); got != "" {
		t.Errorf("level after revoke = %q, want none", got)
	}
}

func TestLastAdministratorStays(t *testing.T) {
	st, one, _ := accessStore(t)
	st.UpsertUser("boss", "h")
	st.UpsertUser("ann", "h")
	st.GrantSite("ann", one.ID, LevelViewer)

	if err := st.SetAdmin("boss", false); !errors.Is(err, ErrLastAdmin) {
		t.Errorf("demoting the only administrator: %v, want ErrLastAdmin", err)
	}
	if err := st.RemoveUser("boss"); !errors.Is(err, ErrLastAdmin) {
		t.Errorf("removing the only administrator: %v, want ErrLastAdmin", err)
	}
	// Turning it off for someone who is not one is not an error.
	if err := st.SetAdmin("ann", false); err != nil {
		t.Errorf("turning it off for an ordinary user: %v", err)
	}
	if err := st.SetAdmin("ann", true); err != nil {
		t.Fatal(err)
	}
	if err := st.SetAdmin("boss", false); err != nil {
		t.Errorf("demoting one of two administrators: %v", err)
	}
	if got := session(t, st, "boss").Level(one.ID); got != "" {
		t.Errorf("former administrator's level = %q, want none", got)
	}

	// Removing a user ends its sessions and takes its access with it.
	token := []byte("token-of-boss")
	if err := st.RemoveUser("boss"); err != nil {
		t.Fatal(err)
	}
	if a, _ := st.AuthSession(token); a != nil {
		t.Error("a removed user still has a session")
	}
	if err := st.RemoveUser("boss"); !errors.Is(err, ErrNoUser) {
		t.Errorf("removing a missing user: %v, want ErrNoUser", err)
	}
}

func TestAtLeast(t *testing.T) {
	for _, c := range []struct {
		have, need string
		want       bool
	}{
		{"", LevelViewer, false}, {"nonsense", LevelViewer, false},
		{LevelViewer, LevelViewer, true}, {LevelViewer, LevelManager, false}, {LevelViewer, LevelAdmin, false},
		{LevelManager, LevelViewer, true}, {LevelManager, LevelManager, true}, {LevelManager, LevelAdmin, false},
		{LevelAdmin, LevelViewer, true}, {LevelAdmin, LevelManager, true}, {LevelAdmin, LevelAdmin, true},
	} {
		if got := AtLeast(c.have, c.need); got != c.want {
			t.Errorf("AtLeast(%q, %q) = %v, want %v", c.have, c.need, got, c.want)
		}
	}
}

// A database made before access existed has accounts that saw everything.
// They must go on seeing everything after the upgrade.
func TestUpgradeKeepsExistingAccounts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	first, err := migrationFS.ReadFile("migrations/0001_initial.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		string(first),
		`create table schema_migrations (version integer primary key)`,
		`insert into schema_migrations (version) values (1)`,
		`insert into users (username, password_hash, created_at) values ('old-one', 'h', 1), ('old-two', 'h', 2)`,
		`insert into events (site_id, ts, local_day, local_hour, kind, visitor, visit) values (1, 5, 20260101, 0, 1, x'00', x'00')`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()

	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	users, err := st.Users()
	if err != nil {
		t.Fatal(err)
	}
	if len(users) != 2 || !users[0].Admin || !users[1].Admin {
		t.Errorf("users after the upgrade = %+v, want two administrators", users)
	}
	// Someone added afterwards starts with nothing.
	if made, _ := st.UpsertUser("new", "h"); made {
		t.Error("a user added after the upgrade became an administrator")
	}
	// Events stored before the upgrade are still there, with nothing in the new columns.
	var n int
	if err := st.r.QueryRow(`select count(*) from events where tz is null and asn is null and network is null`).Scan(&n); err != nil || n != 1 {
		t.Errorf("old events after the upgrade: %d, err %v", n, err)
	}
}
