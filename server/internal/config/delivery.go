package config

// errDeliveryKEK is the refusal of #617: delivery needs the secret store, so a KEK.
const errDeliveryKEK = "is required when alerting.delivery.enabled is true (configure a KEK, or set alerting.delivery.enabled: false)"

// CheckDeliveryKEK refuses alerting.delivery.enabled without kek.provider (#617, T16-040): the
// delivery worker and the dispatcher need the secret store for every integration's secrets and
// the organisation's group key. Only serve and config check --for serve run it; migrate never
// needs a KEK.
func (c *Config) CheckDeliveryKEK() error {
	if c.Alerting.Delivery.Enabled && c.KEK.Provider == "" {
		return &Error{Key: "kek.provider", Msg: errDeliveryKEK}
	}
	return nil
}
