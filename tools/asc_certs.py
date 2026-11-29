#!/usr/bin/env python3
"""Lists and revokes the team's development certificates on App Store Connect.

Each `appstore` run signs its archive with Xcode automatic signing on a fresh GitHub runner, whose empty
keychain makes xcodebuild create a new Apple Development certificate every time. Those certificates stay
on the account until it reaches Apple's limit and the next archive fails (#134).

  list              every certificate, and the hand-made profiles that use it
  prune [--apply]   development certificates created through the API ("Created via API") that no
                    hand-made profile uses; revoked only with --apply
  revoke-keychain   development certificates whose content is in this machine's keychain and that no
                    hand-made profile uses (run last in `appstore`, so the run removes the certificate
                    it created)

A hand-made profile is one that Xcode does not manage: the OTA profile from asc_profile.py keeps its
certificate. Distribution certificates are never revoked.

Usage: asc_certs.py --key-id ID --key-path AuthKey.p8 --issuer UUID <list|prune [--apply]|revoke-keychain>
"""
import argparse
import base64
import subprocess
import sys

from cryptography import x509
from cryptography.hazmat.primitives.serialization import Encoding

from asc_profile import BASE, Asc, token

DEVELOPMENT_TYPES = {"DEVELOPMENT", "IOS_DEVELOPMENT", "MAC_APP_DEVELOPMENT"}
API_CREATED = "Created via API"


def pages(asc: Asc, path: str) -> list[dict]:
    """Every item of a paged collection."""
    items: list[dict] = []
    while path:
        page = asc.call("GET", path)
        items += page["data"]
        nxt = page.get("links", {}).get("next")
        path = nxt.removeprefix(BASE) if nxt else ""
    return items


def xcode_managed(profile_name: str) -> bool:
    """Profiles Xcode creates and replaces itself for automatic signing."""
    return "Team Provisioning Profile" in profile_name or profile_name.startswith("XC ")


def certificates(asc: Asc) -> list[dict]:
    return pages(asc, "/v1/certificates?limit=200")


def kept_by_profiles(asc: Asc) -> dict[str, list[str]]:
    """Certificate id -> names of the hand-made profiles that use it."""
    used: dict[str, list[str]] = {}
    for profile in pages(asc, "/v1/profiles?limit=200&include=certificates&limit[certificates]=50"):
        name = profile["attributes"]["name"]
        if xcode_managed(name):
            continue
        for cert in profile["relationships"]["certificates"].get("data", []):
            used.setdefault(cert["id"], []).append(name)
    return used


def describe(cert: dict, used: dict[str, list[str]]) -> str:
    a = cert["attributes"]
    profiles = ", ".join(used.get(cert["id"], [])) or "-"
    return (f"{cert['id']} {a['certificateType']} \"{a.get('displayName') or a.get('name')}\" "
            f"serial={a.get('serialNumber')} exp={(a.get('expirationDate') or '')[:10]} profiles=[{profiles}]")


def prune_candidates(certs: list[dict], used: dict[str, list[str]]) -> list[dict]:
    return [c for c in certs
            if c["attributes"]["certificateType"] in DEVELOPMENT_TYPES
            and c["attributes"].get("displayName") == API_CREATED
            and c["id"] not in used]


def keychain_ders() -> set[bytes]:
    """DER of every certificate in this Mac's keychain search list."""
    pem = subprocess.run(["security", "find-certificate", "-a", "-p"], capture_output=True, check=True).stdout
    return {c.public_bytes(Encoding.DER) for c in x509.load_pem_x509_certificates(pem)} if pem.strip() else set()


def in_keychain(certs: list[dict], ders: set[bytes], used: dict[str, list[str]]) -> list[dict]:
    return [c for c in certs
            if c["attributes"]["certificateType"] in DEVELOPMENT_TYPES
            and c["id"] not in used
            and base64.b64decode(c["attributes"].get("certificateContent") or "") in ders]


def revoke(asc: Asc, certs: list[dict], used: dict[str, list[str]]) -> None:
    for cert in certs:
        asc.call("DELETE", f"/v1/certificates/{cert['id']}")
        print(f"revoked {describe(cert, used)}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--key-id", required=True)
    ap.add_argument("--key-path", required=True)
    ap.add_argument("--issuer", required=True)
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    prune = sub.add_parser("prune")
    prune.add_argument("--apply", action="store_true", help="revoke (default: print only)")
    sub.add_parser("revoke-keychain")
    args = ap.parse_args()

    asc = Asc(token(args.key_id, args.key_path, args.issuer))
    certs = certificates(asc)
    used = kept_by_profiles(asc)
    if args.command == "list":
        for cert in certs:
            print(describe(cert, used))
        print(f"{len(certs)} certificates")
    elif args.command == "prune":
        doomed = prune_candidates(certs, used)
        if args.apply:
            revoke(asc, doomed, used)
        else:
            for cert in doomed:
                print(f"would revoke {describe(cert, used)}")
        print(f"{len(doomed)} of {len(certs)} certificates {'revoked' if args.apply else 'would be revoked (dry run)'}")
    else:
        mine = in_keychain(certs, keychain_ders(), used)
        if not mine:
            print("no development certificate of this keychain is on the account")
        revoke(asc, mine, used)
    return 0


if __name__ == "__main__":
    sys.exit(main())
