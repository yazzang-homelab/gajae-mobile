#!/usr/bin/env python3
"""Lists and revokes the team's development certificates on App Store Connect.

Each `appstore` run signs its archive with Xcode automatic signing on a fresh GitHub runner, whose empty
keychain makes xcodebuild create a new Apple Development certificate every time. Left on the account,
those certificates pile up until Apple's limit fails the next archive (#134).

  list                      every certificate, and the hand-made profiles that use it
  revoke --id ID [--id ..]  the given development certificates, after review of `list`; refuses the whole
                            request if any of them is not a development certificate, is protected by
                            --protect-cert-id, or a hand-made profile uses it
  snapshot --out FILE       the ids of the development certificates on the account and SHA-256 digests of
                            the DER certificates already in this machine's keychain (before the archive)
  revoke-new --since FILE   development certificates created since FILE whose DER was added to this
                            machine's keychain since FILE (after the export); skips any protected or
                            hand-made-profile certificate and is a no-op when FILE does not exist

Both `revoke` and `revoke-new` fail closed unless at least one protected certificate id is supplied via
`--protect-cert-id` (wired from `vars.ASC_PROTECTED_CERT_IDS` in workflows; `--allow-unprotected` is a
CLI-only escape hatch for testing and must never be set in workflows). Hand-made profile protection
remains active as defense-in-depth. When the data needed to decide is missing, the command stops without
revoking.

Usage: asc_certs.py --key-id ID --key-path AuthKey.p8 --issuer UUID <command> [options]
"""
import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys

import asc_profile
from asc_profile import Asc, token

DEVELOPMENT_TYPES = {"DEVELOPMENT", "IOS_DEVELOPMENT", "MAC_APP_DEVELOPMENT"}
SNAPSHOT_VERSION = 2
PEM_CERT_RE = re.compile(
    rb"-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----"
)


def parse_cert_ids(values: list[str] | None) -> set[str]:
    """Parses repeatable and/or comma/whitespace-separated certificate IDs."""
    ids: set[str] = set()
    for raw in values or []:
        for part in re.split(r"[\s,]+", raw.strip()):
            if part:
                ids.add(part)
    return ids


def require_protected_ids(protected: set[str], allow_unprotected: bool) -> None:
    if not protected and not allow_unprotected:
        raise SystemExit(
            "nothing revoked: no protected certificate IDs configured "
            "(set --protect-cert-id / ASC_PROTECTED_CERT_IDS, or pass --allow-unprotected for CLI-only testing)"
        )


def pages(asc: Asc, path: str) -> list[dict]:
    """Every item of a paged collection."""
    items: list[dict] = []
    while path:
        page = asc.call("GET", path)
        if "data" not in page:
            raise SystemExit(f"ASC GET {path}: no data in the response")
        items += page["data"]
        nxt = page.get("links", {}).get("next")
        path = nxt.removeprefix(asc_profile.BASE) if nxt else ""
    return items


def xcode_managed(profile_name: str) -> bool:
    """Profiles Xcode creates and replaces itself for automatic signing."""
    return "Team Provisioning Profile" in profile_name or profile_name.startswith("XC ")


def development(cert: dict) -> bool:
    return cert["attributes"]["certificateType"] in DEVELOPMENT_TYPES


def certificates(asc: Asc) -> list[dict]:
    return pages(asc, "/v1/certificates?limit=200")


def kept_by_profiles(asc: Asc) -> dict[str, list[str]]:
    """Certificate id -> names of the hand-made profiles that use it, each profile's certificates read in full."""
    used: dict[str, list[str]] = {}
    for profile in pages(asc, "/v1/profiles?limit=200"):
        name = profile["attributes"]["name"]
        if xcode_managed(name):
            continue
        for cert in pages(asc, f"/v1/profiles/{profile['id']}/certificates?limit=200"):
            used.setdefault(cert["id"], []).append(name)
    return used


def describe(cert: dict, used: dict[str, list[str]], protected: set[str] | None = None) -> str:
    a = cert["attributes"]
    profiles = ", ".join(used.get(cert["id"], [])) or "-"
    suffix = " [protected]" if protected and cert["id"] in protected else ""
    return (f"{cert['id']} {a['certificateType']} \"{a.get('displayName') or a.get('name')}\" "
            f"serial={a.get('serialNumber')} exp={(a.get('expirationDate') or '')[:10]} profiles=[{profiles}]{suffix}")


def der_sha256(der: bytes) -> str:
    return hashlib.sha256(der).hexdigest()


def pem_der_hashes(pem: bytes) -> set[str]:
    """SHA-256 hex digest of every X.509 DER certificate block in PEM bytes."""
    hashes: set[str] = set()
    for match in PEM_CERT_RE.finditer(pem):
        der = base64.b64decode(re.sub(rb"\s+", b"", match.group(1)), validate=True)
        if not der:
            raise ValueError("empty PEM certificate block")
        hashes.add(der_sha256(der))
    if pem.strip() and not hashes:
        raise ValueError("non-empty keychain output contained no PEM certificates")
    return hashes


def keychain_der_hashes() -> set[str]:
    """SHA-256 hex digests of every certificate DER in this Mac's keychain search list."""
    pem = subprocess.run(["security", "find-certificate", "-a", "-p"], capture_output=True, check=True).stdout
    return pem_der_hashes(pem)


def write_snapshot(path: str, dev_ids: list[str], key_hashes: set[str]) -> None:
    payload = {
        "version": SNAPSHOT_VERSION,
        "developmentCertIds": sorted(set(dev_ids)),
        "keychainDerSha256": sorted(key_hashes),
    }
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh)
    os.replace(tmp, path)


def load_snapshot(path: str) -> tuple[set[str], set[str]]:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit(f"invalid snapshot {path}: {exc}; nothing revoked") from None
    if not isinstance(data, dict):
        raise SystemExit(
            f"invalid snapshot {path}: expected v{SNAPSHOT_VERSION} object with keychainDerSha256; nothing revoked"
        )
    ids = data.get("developmentCertIds")
    hashes = data.get("keychainDerSha256")
    if (
        data.get("version") != SNAPSHOT_VERSION
        or not isinstance(ids, list)
        or not all(isinstance(x, str) for x in ids)
        or not isinstance(hashes, list)
        or not all(isinstance(x, str) for x in hashes)
    ):
        raise SystemExit(
            f"invalid snapshot {path}: missing or malformed developmentCertIds/keychainDerSha256; nothing revoked"
        )
    return set(ids), set(hashes)


def created_here(
    certs: list[dict],
    before_ids: set[str],
    before_hashes: set[str],
    after_hashes: set[str],
) -> tuple[list[dict], list[dict]]:
    """Splits new development certificates into (added to this runner's keychain, not added here)."""
    new = [c for c in certs if development(c) and c["id"] not in before_ids]
    missing = [c["id"] for c in new if not c["attributes"].get("certificateContent")]
    if missing:
        raise SystemExit(f"no certificate content for {', '.join(missing)}: cannot tell whose they are; nothing revoked")
    added_hashes = after_hashes - before_hashes
    matched: list[dict] = []
    ignored: list[dict] = []
    for cert in new:
        try:
            der = base64.b64decode(cert["attributes"]["certificateContent"], validate=True)
        except Exception as exc:
            raise SystemExit(
                f"invalid certificate content for {cert['id']}: {exc}; nothing revoked"
            ) from None
        if der_sha256(der) in added_hashes:
            matched.append(cert)
        else:
            ignored.append(cert)
    return matched, ignored


def refusals(
    asked: list[str],
    certs: list[dict],
    used: dict[str, list[str]],
    protected: set[str],
) -> list[str]:
    by_id = {c["id"]: c for c in certs}
    reasons: list[str] = []
    for cid in dict.fromkeys(asked):
        cert = by_id.get(cid)
        if cert is None:
            reasons.append(f"{cid}: not on the account")
            continue
        if not development(cert):
            reasons.append(f"{cid}: {cert['attributes']['certificateType']} is not a development certificate")
        if cid in protected:
            reasons.append(f"{cid}: protected by --protect-cert-id")
        if cid in used:
            reasons.append(f"{cid}: used by {', '.join(used[cid])}")
    return reasons


def revoke(
    asc: Asc,
    certs: list[dict],
    used: dict[str, list[str]],
    protected: set[str] | None = None,
) -> list[tuple[dict, str]]:
    """Revokes each certificate, reporting per-ID errors and returning any failures."""
    revoked: list[dict] = []
    failed: list[tuple[dict, str]] = []
    for cert in certs:
        try:
            asc.call("DELETE", f"/v1/certificates/{cert['id']}")
        except SystemExit as exc:
            err = str(exc)
            failed.append((cert, err))
            print(f"failed to revoke {describe(cert, used, protected)}: {err}", file=sys.stderr)
        else:
            revoked.append(cert)
            print(f"revoked {describe(cert, used, protected)}")
    if failed:
        revoked_ids = ", ".join(c["id"] for c in revoked) or "none"
        failed_ids = ", ".join(c["id"] for c, _ in failed)
        print(f"revoke summary: revoked=[{revoked_ids}] failed=[{failed_ids}]", file=sys.stderr)
    return failed


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--key-id", required=True)
    ap.add_argument("--key-path", required=True)
    ap.add_argument("--issuer", required=True)
    sub = ap.add_subparsers(dest="command", required=True)

    ls = sub.add_parser("list")
    ls.add_argument("--protect-cert-id", dest="protect_cert_ids", action="append", default=[])

    by_id = sub.add_parser("revoke")
    by_id.add_argument("--id", dest="ids", action="append", required=True)
    by_id.add_argument("--protect-cert-id", dest="protect_cert_ids", action="append", default=[])
    by_id.add_argument("--allow-unprotected", action="store_true",
                       help="CLI-only testing escape hatch when no protected certificate IDs exist")

    snap = sub.add_parser("snapshot")
    snap.add_argument("--out", required=True)

    new = sub.add_parser("revoke-new")
    new.add_argument("--since", required=True)
    new.add_argument("--protect-cert-id", dest="protect_cert_ids", action="append", default=[])
    new.add_argument("--allow-unprotected", action="store_true",
                     help="CLI-only testing escape hatch when no protected certificate IDs exist")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.command == "revoke-new" and not os.path.exists(args.since):
        print(f"no snapshot at {args.since}: skipping revoke-new; nothing revoked")
        return 0

    protected = parse_cert_ids(getattr(args, "protect_cert_ids", None))
    if args.command in ("revoke", "revoke-new"):
        require_protected_ids(protected, args.allow_unprotected)

    before_ids: set[str] = set()
    before_hashes: set[str] = set()
    if args.command == "revoke-new":
        before_ids, before_hashes = load_snapshot(args.since)

    asc = Asc(token(args.key_id, args.key_path, args.issuer))
    certs = certificates(asc)

    if args.command == "snapshot":
        ids = sorted(c["id"] for c in certs if development(c))
        key_hashes = keychain_der_hashes()
        write_snapshot(args.out, ids, key_hashes)
        print(f"{len(ids)} development certificates on the account, {len(key_hashes)} certificates in keychain")
        return 0

    used = kept_by_profiles(asc)
    if args.command == "list":
        for cert in certs:
            print(describe(cert, used, protected))
        print(f"{len(certs)} certificates")
        return 0

    if args.command == "revoke":
        reasons = refusals(args.ids, certs, used, protected)
        if reasons:
            raise SystemExit("nothing revoked:\n  " + "\n  ".join(reasons))
        wanted = set(args.ids)
        targets = [c for c in certs if c["id"] in wanted]
        failed = revoke(asc, targets, used, protected)
        return 1 if failed else 0

    after_hashes = keychain_der_hashes()
    matched, ignored = created_here(certs, before_ids, before_hashes, after_hashes)
    for cert in ignored:
        print(f"ignored {describe(cert, used, protected)}: not added to this runner's keychain")
    mine: list[dict] = []
    for cert in matched:
        cid = cert["id"]
        skip_reasons: list[str] = []
        if cid in protected:
            skip_reasons.append("protected by --protect-cert-id")
        if cid in used:
            skip_reasons.append(f"used by {', '.join(used[cid])}")
        if skip_reasons:
            print(f"skipped {describe(cert, used, protected)}: {'; '.join(skip_reasons)}")
        else:
            mine.append(cert)
    if not mine:
        print("this run created no revocable development certificate that is still on the account")
        return 0
    failed = revoke(asc, mine, used, protected)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
