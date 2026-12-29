//go:build itest

package rules

import (
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:folder-rules-unchanged (#877): a rule filed in a board folder keeps its folder when that is
// deleted, so the list filter, the filter options, the export and a re-import answer as before.
func TestRulesOfADeletedFolder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			ctx, rc := itestCtx(t), e.rc(e.org)
			f, err := e.boards.CreateFolder(ctx, rc, "Kafka", core.RootFolder)
			if err != nil {
				t.Fatal(err)
			}
			rule := e.createRule(t, e.org, ruleSpec(t, "lag", "a", "up", "threshold", "SEV2", nil))
			e.createRule(t, e.org, ruleSpec(t, "elsewhere", "a", "up", "threshold", "SEV2", nil))
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE uid = $1) WHERE uid = $2", f.UID, rule)
			h := handler(e.svc, e.org)
			type seen struct {
				titles  []string
				options string
				doc     string
				again   []string
			}
			look := func() seen {
				x, err := e.svc.ExportRules(ctx, rc, core.RuleFilter{Folder: f.UID, Readable: readAll})
				if err != nil || len(x.Docs) != 1 {
					t.Fatalf("export: %d documents, %v", len(x.Docs), err)
				}
				doc := yamlDoc(t, x.Docs[0].UID, x.Docs[0].Folder, x.Docs[0].Spec)
				var opts string
				for _, o := range optionsOf(t, h, "folder", "", "").items {
					opts += o.Value + "=" + o.Label + " "
				}
				return seen{titles: listTitles(t, h, "folder="+f.UID).titles, options: opts, doc: doc, again: actions(dryRun(t, e.svc, rc, doc))}
			}
			before := look()
			if !slices.Equal(before.titles, []string{"lag"}) {
				t.Fatalf("the folder's rules are %v", before.titles)
			}
			got, err := e.boards.DeleteFolder(ctx, rc, f.UID, core.FolderDelete{})
			if err != nil || got != (core.FolderDeleted{Parent: core.RootFolder}) {
				t.Fatalf("delete = %+v, %v", got, err)
			}
			after := look()
			if !slices.Equal(after.titles, before.titles) || after.options != before.options || after.doc != before.doc || !slices.Equal(after.again, before.again) {
				t.Errorf("after the delete\n%+v\nwant\n%+v", after, before)
			}
			// A new rule can't be filed there; one that is there still imports (above), a deleted one too.
			fresh := yamlDoc(t, "fresh-1", f.UID, ruleSpec(t, "fresh", "a", "up", "threshold", "SEV2", nil))
			if got := actions(dryRun(t, e.svc, rc, fresh)); !slices.Equal(got, []string{"fresh-1:refused:unknownFolder"}) {
				t.Errorf("a new rule in the deleted folder: %v, want refused:unknownFolder", got)
			}
			// Both in one import, in both orders: the folder is read once.
			for _, docs := range [][2]string{{fresh, after.doc}, {after.doc, fresh}} {
				got := actions(dryRun(t, e.svc, rc, docs[0]+docs[1]))
				if len(got) != 2 || !slices.Contains(got, "fresh-1:refused:unknownFolder") || !slices.Contains(got, rule+":unchanged") {
					t.Errorf("a new and a filed rule: %v", got)
				}
			}
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE uid = $1", rule)
			if got := actions(dryRun(t, e.svc, rc, after.doc)); !slices.Equal(got, []string{rule + ":restore"}) {
				t.Errorf("a deleted rule of the folder: %v, want restore", got)
			}
		})
	}
}
