package core

import (
	"testing"

	"github.com/google/uuid"
)

// A token holds the lower of two roles; an unknown role on either side holds nothing.
func TestLowerRole(t *testing.T) {
	for i, a := range Roles {
		for j, b := range Roles {
			if got := LowerRole(a, b); got != Roles[min(i, j)] {
				t.Errorf("%s and %s: %q", a, b, got)
			}
		}
		for _, x := range []string{"", "owner", "Admin", "admin "} {
			if LowerRole(a, x) != "" || LowerRole(x, a) != "" {
				t.Errorf("%s with %q isn't nothing", a, x)
			}
		}
	}
}

func TestTokenActor(t *testing.T) {
	id := uuid.New()
	sa := Actor{Kind: ActorServiceAccount, ID: id, Name: "terraform"}
	if sa.Viewer() != uuid.Nil || (Actor{Kind: ActorUser, ID: id}).Viewer() != id {
		t.Error("the viewer of a service account is nobody, that of a person the person")
	}
	if sa.AuthorName() != "terraform" {
		t.Error("without a token the author is the name")
	}
	sa.Token, sa.TokenName = uuid.New(), "production"
	if sa.AuthorName() != "terraform (production)" || sa.DisplayName() != "terraform" {
		t.Errorf("author %q, name %q", sa.AuthorName(), sa.DisplayName())
	}
}
