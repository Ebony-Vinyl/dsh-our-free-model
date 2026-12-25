The PEM pair in this directory is a publicly committed, synthetic test identity
for loopback TLS fixtures. It is never a user credential or production trust root.
The tests verify CA trust, hostname checks, certificate/SPKI pins, and explicit DNS
resolve overrides against local servers. No actual provider/channel is exercised.
