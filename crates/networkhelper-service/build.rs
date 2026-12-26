fn main() {
    // Re-evaluate option_env!("NH_UPDATE_PUBKEY") whenever the signing public key env var changes
    // so cached builds of networkhelper-service never embed a stale or empty key.
    println!("cargo:rerun-if-env-changed=NH_UPDATE_PUBKEY");
}
