package email

import "errors"

// MessageView is a stored email body as a reader sees it (#709).
type MessageView struct {
	From    string
	To, Cc  []string
	Subject string
	Text    string
	HTML    string
}

// View reads a body Render built (not yet implemented).
func View(body []byte) (MessageView, error) {
	return MessageView{}, errors.New("email: View is not implemented")
}
