package store

import (
	"database/sql"
	"errors"
	"fmt"
	"sort"
)

// The levels a person can have on a site, lowest first. An administrator has
// the highest on every site without being listed for any.
const (
	LevelViewer  = "viewer"
	LevelManager = "manager"
	LevelAdmin   = "admin"
)

var levelRank = map[string]int{LevelViewer: 1, LevelManager: 2, LevelAdmin: 3}

// AtLeast reports whether level have is enough where need is asked for.
// The empty level, which is no access at all, is never enough.
func AtLeast(have, need string) bool {
	return levelRank[have] > 0 && levelRank[have] >= levelRank[need]
}

// Level is what the session's user is to the site: "admin", "manager",
// "viewer", or "" when the site is not theirs to see.
func (a *AuthSession) Level(siteID int64) string {
	if a == nil {
		return ""
	}
	if a.Admin {
		return LevelAdmin
	}
	return a.Access[siteID]
}

// ErrNoUser is returned when a command names an account that does not exist.
var ErrNoUser = errors.New("no such user")

// ErrLastAdmin is returned instead of leaving the server with no
// administrator, which nobody could undo from the dashboard.
var ErrLastAdmin = errors.New("this is the only administrator; make someone else one first")

func (s *Store) accessOf(userID int64) (map[int64]string, error) {
	rows, err := s.r.Query(`select site_id, level from access where user_id = ?`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var site int64
		var level string
		if err := rows.Scan(&site, &level); err != nil {
			return nil, err
		}
		out[site] = level
	}
	return out, rows.Err()
}

// Grant is one site given to a user.
type Grant struct {
	SiteID int64
	Level  string
}

// UserAccess is an account and what it may see.
type UserAccess struct {
	Username string
	Admin    bool
	Grants   []Grant // ordered by site
}

// Users lists every account with its access, ordered by name.
func (s *Store) Users() ([]UserAccess, error) {
	rows, err := s.r.Query(`select id, username, admin from users order by username collate nocase, id`)
	if err != nil {
		return nil, err
	}
	var out []UserAccess
	var ids []int64
	for rows.Next() {
		var id int64
		var u UserAccess
		if err := rows.Scan(&id, &u.Username, &u.Admin); err != nil {
			rows.Close()
			return nil, err
		}
		out, ids = append(out, u), append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i, id := range ids {
		access, err := s.accessOf(id)
		if err != nil {
			return nil, err
		}
		for site, level := range access {
			out[i].Grants = append(out[i].Grants, Grant{site, level})
		}
		sort.Slice(out[i].Grants, func(a, b int) bool { return out[i].Grants[a].SiteID < out[i].Grants[b].SiteID })
	}
	return out, nil
}

// SetAdmin makes the named user an administrator, or an ordinary user again.
// The last administrator cannot be made ordinary.
func (s *Store) SetAdmin(username string, admin bool) error {
	return s.changeUser(username, func(tx *sql.Tx, id int64) error {
		if admin {
			_, err := tx.Exec(`update users set admin = 1 where id = ?`, id)
			return err
		}
		res, err := tx.Exec(`update users set admin = 0 where id = ?
			and (admin = 0 or exists (select 1 from users where admin = 1 and id <> ?))`, id, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrLastAdmin
		}
		return nil
	})
}

// GrantSite lets the named user see a site, as a viewer or a manager. A
// level given earlier for the same site is replaced.
func (s *Store) GrantSite(username string, siteID int64, level string) error {
	if level != LevelViewer && level != LevelManager {
		return fmt.Errorf("level %q: want viewer or manager", level)
	}
	return s.changeUser(username, func(tx *sql.Tx, id int64) error {
		var n int
		if err := tx.QueryRow(`select count(*) from sites where id = ?`, siteID).Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("no site with ID %d", siteID)
		}
		_, err := tx.Exec(`insert into access (user_id, site_id, level) values (?, ?, ?)
			on conflict (user_id, site_id) do update set level = excluded.level`, id, siteID, level)
		return err
	})
}

// RevokeSite takes a site away from the named user. It reports whether there
// was anything to take.
func (s *Store) RevokeSite(username string, siteID int64) (bool, error) {
	var had bool
	err := s.changeUser(username, func(tx *sql.Tx, id int64) error {
		res, err := tx.Exec(`delete from access where user_id = ? and site_id = ?`, id, siteID)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		had = n > 0
		return nil
	})
	return had, err
}

// RemoveUser deletes the named account, with its sessions and its access.
// The last administrator cannot be removed.
func (s *Store) RemoveUser(username string) error {
	return s.changeUser(username, func(tx *sql.Tx, id int64) error {
		res, err := tx.Exec(`delete from users where id = ?
			and (admin = 0 or exists (select 1 from users where admin = 1 and id <> ?))`, id, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrLastAdmin
		}
		return nil
	})
}

// changeUser runs fn for the named user inside one transaction.
func (s *Store) changeUser(username string, fn func(tx *sql.Tx, id int64) error) error {
	tx, err := s.w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var id int64
	err = tx.QueryRow(`select id from users where username = ?`, username).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNoUser
	}
	if err != nil {
		return err
	}
	if err := fn(tx, id); err != nil {
		return err
	}
	return tx.Commit()
}
