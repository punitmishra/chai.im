//! Session management for encrypted conversations.

use crate::keys::{IdentityKeyPair, OneTimePreKey, PreKeyBundle, SignedPreKey};
use crate::ratchet::{DoubleRatchet, MessageHeader};
use crate::sender_key::{
    SenderKey, SenderKeyDistributionMessage, SenderKeyMessage, SenderKeyRecord,
};
use crate::x3dh::{X3DHInitialMessage, X3DHReceiver, X3DHSender};
use crate::{CryptoError, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// An encrypted session with a peer.
#[derive(Serialize, Deserialize)]
pub struct Session {
    /// Peer identifier.
    pub peer_id: String,
    /// Double Ratchet state.
    ratchet: DoubleRatchet,
    /// Whether this session was initialized by us.
    pub is_initiator: bool,
}

impl Session {
    /// Create a new session as the initiator (sender).
    pub fn initiate(
        our_identity: &IdentityKeyPair,
        peer_id: String,
        their_bundle: &PreKeyBundle,
    ) -> Result<(Self, X3DHInitialMessage)> {
        let sender = X3DHSender::new(our_identity.clone());
        let (shared_secret, initial_message) = sender.initiate(their_bundle)?;

        // Initialize Double Ratchet with their signed prekey as initial DH
        let ratchet = DoubleRatchet::init_sender(shared_secret, their_bundle.signed_prekey);

        Ok((
            Self {
                peer_id,
                ratchet,
                is_initiator: true,
            },
            initial_message,
        ))
    }

    /// Create a new session as the receiver.
    pub fn receive(
        our_identity: &IdentityKeyPair,
        our_signed_prekey: &SignedPreKey,
        our_one_time_prekeys: &mut Vec<OneTimePreKey>,
        peer_id: String,
        initial_message: &X3DHInitialMessage,
    ) -> Result<Self> {
        let mut receiver = X3DHReceiver::new(
            our_identity.clone(),
            our_signed_prekey.clone(),
            std::mem::take(our_one_time_prekeys),
        );

        let shared_secret = receiver.receive(initial_message)?;

        // Initialize Double Ratchet with our signed prekey
        let ratchet =
            DoubleRatchet::init_receiver(shared_secret, our_signed_prekey.key_pair.clone());

        Ok(Self {
            peer_id,
            ratchet,
            is_initiator: false,
        })
    }

    /// Encrypt a message for this peer.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<EncryptedMessage> {
        let (header, ciphertext) = self.ratchet.encrypt(plaintext)?;
        Ok(EncryptedMessage { header, ciphertext })
    }

    /// Decrypt a message from this peer.
    pub fn decrypt(&mut self, message: &EncryptedMessage) -> Result<Vec<u8>> {
        self.ratchet.decrypt(&message.header, &message.ciphertext)
    }

    /// Export session state for storage.
    pub fn export(&self) -> Result<Vec<u8>> {
        bincode::serialize(self).map_err(|e| CryptoError::SerializationError(e.to_string()))
    }

    /// Import session state from storage.
    pub fn import(data: &[u8]) -> Result<Self> {
        let mut session: Self = bincode::deserialize(data)
            .map_err(|e| CryptoError::DeserializationError(e.to_string()))?;
        session.ratchet.restore_keys();
        Ok(session)
    }
}

/// An encrypted message with header.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedMessage {
    pub header: MessageHeader,
    pub ciphertext: Vec<u8>,
}

impl EncryptedMessage {
    /// Serialize for transmission.
    pub fn to_bytes(&self) -> Result<Vec<u8>> {
        bincode::serialize(self).map_err(|e| CryptoError::SerializationError(e.to_string()))
    }

    /// Deserialize from bytes.
    pub fn from_bytes(data: &[u8]) -> Result<Self> {
        bincode::deserialize(data).map_err(|e| CryptoError::DeserializationError(e.to_string()))
    }
}

/// Payload for a prekey (initial) message.
/// Bundles the X3DH handshake data with the first encrypted message so the
/// receiver can establish the session and decrypt in one step.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrekeyMessagePayload {
    pub initial_message: X3DHInitialMessage,
    pub encrypted_message: EncryptedMessage,
}

impl PrekeyMessagePayload {
    /// Serialize for transmission.
    pub fn to_bytes(&self) -> Result<Vec<u8>> {
        bincode::serialize(self).map_err(|e| CryptoError::SerializationError(e.to_string()))
    }

    /// Deserialize from bytes.
    pub fn from_bytes(data: &[u8]) -> Result<Self> {
        bincode::deserialize(data).map_err(|e| CryptoError::DeserializationError(e.to_string()))
    }
}

/// Manages multiple sessions with different peers.
pub struct SessionManager {
    /// Our identity key pair.
    identity: IdentityKeyPair,
    /// Our current signed prekey.
    signed_prekey: SignedPreKey,
    /// Pool of one-time prekeys.
    one_time_prekeys: Vec<OneTimePreKey>,
    /// Active sessions by peer ID.
    sessions: HashMap<String, Session>,
    /// Next one-time prekey ID.
    next_prekey_id: u32,
    /// Our own sender key per group (for sending group messages).
    sender_keys: HashMap<String, SenderKey>,
    /// Received peer sender keys, keyed by (group_id, sender_id).
    peer_sender_keys: HashMap<(String, String), SenderKeyRecord>,
}

impl SessionManager {
    /// Create a new session manager.
    pub fn new() -> Self {
        let identity = IdentityKeyPair::generate();
        let signed_prekey = SignedPreKey::generate(1, &identity);

        Self {
            identity,
            signed_prekey,
            one_time_prekeys: Vec::new(),
            sessions: HashMap::new(),
            next_prekey_id: 1,
            sender_keys: HashMap::new(),
            peer_sender_keys: HashMap::new(),
        }
    }

    /// Create from existing identity.
    pub fn from_identity(identity: IdentityKeyPair) -> Self {
        let signed_prekey = SignedPreKey::generate(1, &identity);

        Self {
            identity,
            signed_prekey,
            one_time_prekeys: Vec::new(),
            sessions: HashMap::new(),
            next_prekey_id: 1,
            sender_keys: HashMap::new(),
            peer_sender_keys: HashMap::new(),
        }
    }

    /// Get our public prekey bundle for registration.
    pub fn get_prekey_bundle(&self) -> PreKeyBundle {
        let one_time = self.one_time_prekeys.first();
        PreKeyBundle::new(&self.identity, &self.signed_prekey, one_time)
    }

    /// Generate new one-time prekeys.
    pub fn generate_one_time_prekeys(&mut self, count: u32) -> Vec<(u32, [u8; 32])> {
        let mut keys = Vec::with_capacity(count as usize);

        for _ in 0..count {
            let prekey = OneTimePreKey::generate(self.next_prekey_id);
            keys.push((prekey.id, prekey.public_key().to_bytes()));
            self.one_time_prekeys.push(prekey);
            self.next_prekey_id += 1;
        }

        keys
    }

    /// Initiate a session with a peer.
    pub fn initiate_session(
        &mut self,
        peer_id: String,
        their_bundle: &PreKeyBundle,
    ) -> Result<(EncryptedMessage, X3DHInitialMessage)> {
        let (session, initial_message) =
            Session::initiate(&self.identity, peer_id.clone(), their_bundle)?;

        self.sessions.insert(peer_id.clone(), session);

        // Create an initial encrypted message (empty or with metadata)
        // This would typically contain the X3DH initial message
        let initial_ciphertext = bincode::serialize(&initial_message)
            .map_err(|e| CryptoError::SerializationError(e.to_string()))?;

        let session = self.sessions.get_mut(&peer_id).unwrap();
        let encrypted = session.encrypt(&initial_ciphertext)?;

        Ok((encrypted, initial_message))
    }

    /// Receive a session from a peer.
    pub fn receive_session(
        &mut self,
        peer_id: String,
        initial_message: &X3DHInitialMessage,
    ) -> Result<()> {
        let session = Session::receive(
            &self.identity,
            &self.signed_prekey,
            &mut self.one_time_prekeys,
            peer_id.clone(),
            initial_message,
        )?;

        self.sessions.insert(peer_id, session);
        Ok(())
    }

    /// Get a session for a peer.
    pub fn get_session(&self, peer_id: &str) -> Option<&Session> {
        self.sessions.get(peer_id)
    }

    /// Get a mutable session for a peer.
    pub fn get_session_mut(&mut self, peer_id: &str) -> Option<&mut Session> {
        self.sessions.get_mut(peer_id)
    }

    /// Restore a previously-exported session for a peer (e.g. rehydrated from
    /// client-side storage after a reload). Overwrites any existing session.
    pub fn import_session(&mut self, peer_id: &str, data: &[u8]) -> Result<()> {
        let session = Session::import(data)?;
        self.sessions.insert(peer_id.to_string(), session);
        Ok(())
    }

    /// Encrypt a message for a peer.
    pub fn encrypt(&mut self, peer_id: &str, plaintext: &[u8]) -> Result<EncryptedMessage> {
        let session = self
            .sessions
            .get_mut(peer_id)
            .ok_or_else(|| CryptoError::SessionNotFound(peer_id.to_string()))?;
        session.encrypt(plaintext)
    }

    /// Decrypt a message from a peer.
    pub fn decrypt(&mut self, peer_id: &str, message: &EncryptedMessage) -> Result<Vec<u8>> {
        let session = self
            .sessions
            .get_mut(peer_id)
            .ok_or_else(|| CryptoError::SessionNotFound(peer_id.to_string()))?;
        session.decrypt(message)
    }

    /// Initiate a session with a peer and encrypt the first message.
    /// Returns the PrekeyMessagePayload bytes (bincode format) compatible
    /// with both CLI and web clients.
    pub fn initiate_and_encrypt(
        &mut self,
        peer_id: String,
        their_bundle: &PreKeyBundle,
        plaintext: &[u8],
    ) -> Result<Vec<u8>> {
        let (mut session, initial_message) =
            Session::initiate(&self.identity, peer_id.clone(), their_bundle)?;

        let encrypted_message = session.encrypt(plaintext)?;
        self.sessions.insert(peer_id, session);

        let payload = PrekeyMessagePayload {
            initial_message,
            encrypted_message,
        };

        payload.to_bytes()
    }

    /// Receive a prekey message: establish session and decrypt.
    /// Parses PrekeyMessagePayload (bincode format), establishes the session,
    /// and returns the decrypted plaintext.
    pub fn receive_and_decrypt(&mut self, peer_id: String, ciphertext: &[u8]) -> Result<Vec<u8>> {
        let payload = PrekeyMessagePayload::from_bytes(ciphertext)?;

        let session = Session::receive(
            &self.identity,
            &self.signed_prekey,
            &mut self.one_time_prekeys,
            peer_id.clone(),
            &payload.initial_message,
        )?;

        self.sessions.insert(peer_id.clone(), session);

        let session = self.sessions.get_mut(&peer_id).unwrap();
        session.decrypt(&payload.encrypted_message)
    }

    /// Export identity key bytes.
    pub fn identity_bytes(&self) -> [u8; 32] {
        self.identity.to_bytes()
    }

    /// Get public identity key.
    pub fn public_identity(&self) -> crate::keys::IdentityPublicKey {
        self.identity.public_key()
    }

    // --- Group messaging (Sender Keys) ---

    /// Ensure we have our own sender key for `group_id`, creating one if needed,
    /// and return the distribution message to hand to group members. Idempotent:
    /// calling it again returns the existing key's distribution message (at its
    /// current iteration, so a newly-added member only decrypts from now on).
    pub fn create_sender_key(&mut self, group_id: &str) -> SenderKeyDistributionMessage {
        let key = self
            .sender_keys
            .entry(group_id.to_string())
            .or_insert_with(|| SenderKey::generate(1));
        key.distribution_message()
    }

    /// The distribution message for our existing sender key, if we have one.
    pub fn sender_key_distribution(&self, group_id: &str) -> Option<SenderKeyDistributionMessage> {
        self.sender_keys
            .get(group_id)
            .map(|k| k.distribution_message())
    }

    /// Install a peer's sender key received (decrypted) over the pairwise channel.
    pub fn process_sender_key_distribution(
        &mut self,
        group_id: &str,
        sender_id: &str,
        distribution: &SenderKeyDistributionMessage,
    ) -> Result<()> {
        let record = SenderKeyRecord::from_distribution(distribution)?;
        self.peer_sender_keys
            .insert((group_id.to_string(), sender_id.to_string()), record);
        Ok(())
    }

    /// Encrypt a group message with our sender key (must be created first).
    pub fn group_encrypt(&mut self, group_id: &str, plaintext: &[u8]) -> Result<SenderKeyMessage> {
        let key = self
            .sender_keys
            .get_mut(group_id)
            .ok_or_else(|| CryptoError::SessionNotFound(format!("no sender key for {group_id}")))?;
        key.encrypt(plaintext)
    }

    /// Decrypt a group message from `sender_id` using their installed sender key.
    pub fn group_decrypt(
        &mut self,
        group_id: &str,
        sender_id: &str,
        message: &SenderKeyMessage,
    ) -> Result<Vec<u8>> {
        let record = self
            .peer_sender_keys
            .get_mut(&(group_id.to_string(), sender_id.to_string()))
            .ok_or_else(|| {
                CryptoError::SessionNotFound(format!(
                    "no sender key from {sender_id} in {group_id}"
                ))
            })?;
        record.decrypt(message)
    }

    /// Whether we have created our own sender key for a group.
    pub fn has_sender_key(&self, group_id: &str) -> bool {
        self.sender_keys.contains_key(group_id)
    }
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_sender_key_flow() {
        // Alice and Bob are in a group. Alice creates her sender key and
        // distributes it to Bob; Bob can then decrypt Alice's group messages.
        let mut alice = SessionManager::new();
        let mut bob = SessionManager::new();
        let group = "group_123";
        let alice_id = "alice";

        let dist = alice.create_sender_key(group);
        bob.process_sender_key_distribution(group, alice_id, &dist)
            .unwrap();

        let m1 = alice.group_encrypt(group, b"hello team").unwrap();
        let m2 = alice.group_encrypt(group, b"second message").unwrap();
        assert_eq!(
            bob.group_decrypt(group, alice_id, &m1).unwrap(),
            b"hello team"
        );
        assert_eq!(
            bob.group_decrypt(group, alice_id, &m2).unwrap(),
            b"second message"
        );

        // Bob without Alice's key for another group cannot decrypt.
        assert!(bob.group_decrypt("other", alice_id, &m1).is_err());
        // Alice cannot encrypt for a group she has no sender key in.
        assert!(alice.group_encrypt("other", b"x").is_err());
    }

    #[test]
    fn import_session_restores_usable_session() {
        // Establish alice<->bob and exchange one message.
        let mut alice = SessionManager::new();
        let mut bob = SessionManager::new();
        bob.generate_one_time_prekeys(10);
        let (_, initial) = alice
            .initiate_session("bob".into(), &bob.get_prekey_bundle())
            .unwrap();
        bob.receive_session("alice".into(), &initial).unwrap();
        let m1 = alice.encrypt("bob", b"first").unwrap();
        assert_eq!(bob.decrypt("alice", &m1).unwrap(), b"first");

        // Export bob's session, then rehydrate a FRESH manager from it
        // (simulating a page reload where only exported bytes survived).
        let exported = bob.get_session("alice").unwrap().export().unwrap();
        let mut bob2 = SessionManager::new();
        assert!(bob2.get_session("alice").is_none());
        bob2.import_session("alice", &exported).unwrap();
        assert!(bob2.get_session("alice").is_some());

        // The restored session continues the ratchet and decrypts the next message.
        let m2 = alice.encrypt("bob", b"after reload").unwrap();
        assert_eq!(bob2.decrypt("alice", &m2).unwrap(), b"after reload");
    }

    #[test]
    fn test_session_manager_flow() {
        // Alice creates a session manager
        let mut alice = SessionManager::new();
        alice.generate_one_time_prekeys(10);

        // Bob creates a session manager
        let mut bob = SessionManager::new();
        bob.generate_one_time_prekeys(10);

        // Alice gets Bob's prekey bundle
        let bob_bundle = bob.get_prekey_bundle();

        // Alice initiates a session with Bob
        let (_, initial) = alice.initiate_session("bob".into(), &bob_bundle).unwrap();

        // Bob receives the session
        bob.receive_session("alice".into(), &initial).unwrap();

        // Alice sends a message
        let message = b"Hello, Bob!";
        let encrypted = alice.encrypt("bob", message).unwrap();

        // Bob decrypts
        let decrypted = bob.decrypt("alice", &encrypted).unwrap();
        assert_eq!(message.as_slice(), decrypted.as_slice());

        // Bob replies
        let reply = b"Hello, Alice!";
        let encrypted_reply = bob.encrypt("alice", reply).unwrap();

        // Alice decrypts
        let decrypted_reply = alice.decrypt("bob", &encrypted_reply).unwrap();
        assert_eq!(reply.as_slice(), decrypted_reply.as_slice());
    }

    #[test]
    fn test_prekey_message_payload_flow() {
        // This test mimics the real TUI↔Bot flow:
        // 1. Sender gets receiver's PreKeyBundle
        // 2. Sender initiates session, encrypts, bundles into PrekeyMessagePayload
        // 3. Payload is serialized → deserialized (simulating network)
        // 4. Receiver parses payload, establishes session, decrypts

        let bob_identity = IdentityKeyPair::generate();
        let bob_spk = SignedPreKey::generate(1, &bob_identity);
        let mut bob_otps = vec![OneTimePreKey::generate(1), OneTimePreKey::generate(2)];

        let bob_bundle = crate::keys::PreKeyBundle::new(&bob_identity, &bob_spk, bob_otps.first());

        // Alice initiates
        let alice_identity = IdentityKeyPair::generate();
        let (mut alice_session, initial_message) =
            Session::initiate(&alice_identity, "bob".into(), &bob_bundle).unwrap();

        // Alice encrypts and bundles
        let plaintext = b"Hello from Alice!";
        let encrypted_message = alice_session.encrypt(plaintext).unwrap();
        let payload = PrekeyMessagePayload {
            initial_message,
            encrypted_message,
        };

        // Serialize → Deserialize (network simulation)
        let wire_bytes = payload.to_bytes().unwrap();
        let received = PrekeyMessagePayload::from_bytes(&wire_bytes).unwrap();

        // Bob receives
        let mut bob_session = Session::receive(
            &bob_identity,
            &bob_spk,
            &mut bob_otps,
            "alice".into(),
            &received.initial_message,
        )
        .unwrap();

        let decrypted = bob_session.decrypt(&received.encrypted_message).unwrap();
        assert_eq!(plaintext.as_slice(), decrypted.as_slice());

        // Bob replies (Normal message, no payload wrapper needed)
        let reply = b"Hello from Bob!";
        let encrypted_reply = bob_session.encrypt(reply).unwrap();
        let reply_bytes = encrypted_reply.to_bytes().unwrap();
        let received_reply = EncryptedMessage::from_bytes(&reply_bytes).unwrap();
        let decrypted_reply = alice_session.decrypt(&received_reply).unwrap();
        assert_eq!(reply.as_slice(), decrypted_reply.as_slice());
    }
}
