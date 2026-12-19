// Package secret encrypts small values at rest (the SimpleFin access URL) with AES-256-GCM.
package secret

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
)

// Box seals and opens values with a key derived from the app secret.
type Box struct{ aead cipher.AEAD }

// New derives the key from APP_SECRET. Changing the secret makes stored values unreadable.
func New(appSecret string) (*Box, error) {
	if len(appSecret) < 16 {
		return nil, errors.New("APP_SECRET must be at least 16 characters")
	}
	key := sha256.Sum256([]byte("cashflow/secret-box/v1:" + appSecret))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Box{aead: aead}, nil
}

// Seal returns nonce || ciphertext.
func (b *Box) Seal(plain []byte) ([]byte, error) {
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return b.aead.Seal(nonce, nonce, plain, nil), nil
}

// Open reverses Seal.
func (b *Box) Open(sealed []byte) ([]byte, error) {
	n := b.aead.NonceSize()
	if len(sealed) < n {
		return nil, errors.New("sealed value too short")
	}
	plain, err := b.aead.Open(nil, sealed[:n], sealed[n:], nil)
	if err != nil {
		return nil, errors.New("cannot decrypt (was APP_SECRET changed?)")
	}
	return plain, nil
}
