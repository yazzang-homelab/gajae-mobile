#!/usr/bin/env python3
"""Mocked unit and local-HTTP tests for tools/asc_certs.py (never contacts live Apple APIs)."""
import base64
import contextlib
import datetime
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlparse

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

sys.path.insert(0, str(Path(__file__).resolve().parent))
import asc_certs
import asc_profile


def make_test_cert(common_name: str) -> tuple[bytes, bytes]:
    """Generates a self-signed ephemeral X.509 cert and returns (der_bytes, pem_bytes)."""
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=365))
        .sign(key, hashes.SHA256())
    )
    return cert.public_bytes(serialization.Encoding.DER), cert.public_bytes(serialization.Encoding.PEM)


def make_es256_key_file(directory: str) -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    path = os.path.join(directory, "AuthKey_TESTKEY.p8")
    with open(path, "wb") as fh:
        fh.write(pem)
    return path


def cert_item(
    cid: str,
    cert_type: str = "DEVELOPMENT",
    name: str = "Apple Development",
    der: bytes | None = None,
    include_content: bool = True,
) -> dict:
    attrs = {
        "certificateType": cert_type,
        "displayName": name,
        "serialNumber": f"SER-{cid}",
        "expirationDate": "2027-11-29T00:00:00Z",
    }
    if include_content and der is not None:
        attrs["certificateContent"] = base64.b64encode(der).decode("ascii")
    return {"id": cid, "type": "certificates", "attributes": attrs}


class FakeAscServer:
    """In-process HTTP mock of the App Store Connect certificates/profiles endpoints."""

    def __init__(self) -> None:
        self.certs: list[dict] = []
        self.profiles: list[dict] = []
        self.profile_certs: dict[str, list[dict]] = {}
        self.page_size: int = 2
        self.fail_delete_ids: dict[str, int] = {}
        self.requests: list[tuple[str, str]] = []
        self.deleted_ids: list[str] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def start(self) -> None:
        state = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                pass

            def _send_json(self, status: int, body: dict | None = None) -> None:
                raw = json.dumps(body).encode("utf-8") if body is not None else b""
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                if raw:
                    self.wfile.write(raw)

            def _paginate(self, items: list[dict], base_path: str, page: int) -> dict:
                ps = state.page_size
                start = page * ps
                chunk = items[start : start + ps]
                links = {}
                if start + ps < len(items):
                    links["next"] = f"{state.base_url}{base_path}?limit=200&page={page + 1}"
                return {"data": chunk, "links": links}

            def do_GET(self) -> None:
                state.requests.append(("GET", self.path))
                if not self.headers.get("Authorization", "").startswith("Bearer "):
                    self._send_json(401, {"errors": [{"detail": "missing bearer"}]})
                    return
                parsed = urlparse(self.path)
                page = int(parse_qs(parsed.query).get("page", ["0"])[0])
                if parsed.path == "/v1/certificates":
                    self._send_json(200, self._paginate(state.certs, "/v1/certificates", page))
                elif parsed.path == "/v1/profiles":
                    self._send_json(200, self._paginate(state.profiles, "/v1/profiles", page))
                elif parsed.path.startswith("/v1/profiles/") and parsed.path.endswith("/certificates"):
                    pid = parsed.path.split("/")[3]
                    self._send_json(200, self._paginate(state.profile_certs.get(pid, []), parsed.path, page))
                else:
                    self._send_json(404, {"errors": [{"detail": f"unknown path {parsed.path}"}]})

            def do_DELETE(self) -> None:
                state.requests.append(("DELETE", self.path))
                if not self.path.startswith("/v1/certificates/"):
                    self._send_json(404, {"errors": [{"detail": "not found"}]})
                    return
                cid = self.path.split("/")[-1]
                if cid in state.fail_delete_ids:
                    self._send_json(state.fail_delete_ids[cid], {"errors": [{"detail": f"boom {cid}"}]})
                    return
                state.deleted_ids.append(cid)
                state.certs = [c for c in state.certs if c["id"] != cid]
                self._send_json(204, None)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None


class AscCertsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.key_path = make_es256_key_file(self.tmpdir.name)
        self.server = FakeAscServer()
        self.server.start()
        self._orig_base = asc_profile.BASE
        asc_profile.BASE = self.server.base_url

        self.c_ota = make_test_cert("OTA Dev")
        self.c_old = make_test_cert("Old Runner")
        self.c_ci1 = make_test_cert("CI Run 1")
        self.c_ci2 = make_test_cert("CI Run 2")
        self.c_ci3 = make_test_cert("CI Run 3")
        self.c_dist = make_test_cert("App Store Dist")
        self.c_run = make_test_cert("This Run")
        self.c_other = make_test_cert("Concurrent Runner")
        self.c_pre_kc = make_test_cert("Preexisting In Keychain")
        self.c_prof_new = make_test_cert("Profile New")

    def tearDown(self) -> None:
        asc_profile.BASE = self._orig_base
        self.server.stop()
        self.tmpdir.cleanup()

    def run_cli(self, subargs: list[str], keychain_pems: list[bytes] | None = None) -> tuple[int, str, str]:
        argv = ["--key-id", "TESTKEY", "--key-path", self.key_path, "--issuer", "00000000-0000-0000-0000-000000000000", *subargs]
        stdout = io.StringIO()
        stderr = io.StringIO()
        pem_blob = b"\n".join(keychain_pems or [])
        fake_proc = mock.Mock(stdout=pem_blob)
        with (
            mock.patch.object(asc_certs.subprocess, "run", return_value=fake_proc),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            try:
                rc = asc_certs.main(argv)
            except SystemExit as exc:
                if isinstance(exc.code, int):
                    rc = exc.code
                else:
                    rc = 1
                    if exc.code:
                        stderr.write(str(exc.code) + "\n")
        return rc, stdout.getvalue(), stderr.getvalue()

    def test_parse_cert_ids(self) -> None:
        self.assertEqual(asc_certs.parse_cert_ids(None), set())
        self.assertEqual(asc_certs.parse_cert_ids(["", "  ,  "]), set())
        self.assertEqual(
            asc_certs.parse_cert_ids(["73FQVF9395, ABC123", "DEF456  73FQVF9395"]),
            {"73FQVF9395", "ABC123", "DEF456"},
        )

    def test_pem_der_hashes_rejects_non_pem_garbage(self) -> None:
        self.assertEqual(asc_certs.pem_der_hashes(b""), set())
        self.assertEqual(asc_certs.pem_der_hashes(b"   \n"), set())
        with self.assertRaises(ValueError):
            asc_certs.pem_der_hashes(b"not a pem certificate")

    def test_list_pagination_profiles_and_protected_annotation(self) -> None:
        self.server.page_size = 2
        self.server.certs = [
            cert_item("CI1", "DEVELOPMENT", "Runner 1", self.c_ci1[0]),
            cert_item("CI2", "IOS_DEVELOPMENT", "Runner 2", self.c_ci2[0]),
            cert_item("OTA1", "DEVELOPMENT", "OTA Dev", self.c_ota[0]),
            cert_item("DIST1", "IOS_DISTRIBUTION", "Dist", self.c_dist[0]),
        ]
        self.server.profiles = [
            {"id": "P_XC1", "attributes": {"name": "iOS Team Provisioning Profile: dev.gajae.gjcmobile"}},
            {"id": "P_XC2", "attributes": {"name": "XC iOS: dev.gajae.gjcmobile"}},
            {"id": "P_OTA", "attributes": {"name": "GJC Mobile Development"}},
        ]
        # Place OTA1 on page 2 of P_OTA's certificates (page_size=2 -> index 2).
        self.server.profile_certs = {
            "P_OTA": [{"id": "DUMMY1"}, {"id": "DUMMY2"}, {"id": "OTA1"}],
        }

        rc, out, err = self.run_cli(["list", "--protect-cert-id", "OTA1"])
        self.assertEqual(rc, 0, err)
        self.assertIn("OTA1 DEVELOPMENT \"OTA Dev\"", out)
        self.assertIn("profiles=[GJC Mobile Development] [protected]", out)
        self.assertIn("CI1 DEVELOPMENT \"Runner 1\"", out)
        self.assertIn("4 certificates", out)
        self.assertEqual(self.server.deleted_ids, [])

        # list also succeeds when no protected IDs are configured.
        rc2, out2, err2 = self.run_cli(["list", "--protect-cert-id", ""])
        self.assertEqual(rc2, 0, err2)
        self.assertIn("4 certificates", out2)
        self.assertNotIn("[protected]", out2)

    def test_revoke_and_revoke_new_fail_closed_without_protected_ids(self) -> None:
        self.server.certs = [cert_item("CI1", "DEVELOPMENT", "Runner 1", self.c_ci1[0])]
        snap_path = os.path.join(self.tmpdir.name, "certs-before.json")
        asc_certs.write_snapshot(snap_path, [], set())

        for extra in ([], ["--protect-cert-id", ""], ["--protect-cert-id", " ,  "]):
            self.server.requests.clear()
            rc, _, err = self.run_cli(["revoke", "--id", "CI1", *extra])
            self.assertNotEqual(rc, 0)
            self.assertIn("no protected certificate IDs configured", err)
            self.assertEqual(self.server.requests, [])
            self.assertEqual(self.server.deleted_ids, [])

            rc2, _, err2 = self.run_cli(["revoke-new", "--since", snap_path, *extra])
            self.assertNotEqual(rc2, 0)
            self.assertIn("no protected certificate IDs configured", err2)
            self.assertEqual(self.server.requests, [])
            self.assertEqual(self.server.deleted_ids, [])

    def test_revoke_refuses_explicit_protected_id_even_without_profile(self) -> None:
        # OTA1 has NO profiles referencing it (simulating profile deletion/rename during asc_profile.py).
        self.server.certs = [
            cert_item("CI1", "DEVELOPMENT", "Runner 1", self.c_ci1[0]),
            cert_item("OTA1", "DEVELOPMENT", "OTA Dev", self.c_ota[0]),
        ]
        self.server.profiles = []

        rc, _, err = self.run_cli(["revoke", "--id", "CI1", "--id", "OTA1", "--protect-cert-id", "OTA1"])
        self.assertNotEqual(rc, 0)
        self.assertIn("nothing revoked", err)
        self.assertIn("OTA1: protected by --protect-cert-id", err)
        self.assertEqual(self.server.deleted_ids, [])

    def test_revoke_defense_in_depth_profile_dist_and_missing(self) -> None:
        self.server.page_size = 1
        self.server.certs = [
            cert_item("CI1", "DEVELOPMENT", "Runner 1", self.c_ci1[0]),
            cert_item("PROF1", "DEVELOPMENT", "Hand-made profile cert", self.c_ota[0]),
            cert_item("DIST1", "IOS_DISTRIBUTION", "Dist", self.c_dist[0]),
        ]
        self.server.profiles = [{"id": "P_OTA", "attributes": {"name": "GJC Mobile Development"}}]
        self.server.profile_certs = {"P_OTA": [{"id": "OTHER"}, {"id": "PROF1"}]}

        for bad_id, expected in (
            ("PROF1", "used by GJC Mobile Development"),
            ("DIST1", "not a development certificate"),
            ("NOPE", "not on the account"),
        ):
            rc, _, err = self.run_cli(["revoke", "--id", "CI1", "--id", bad_id, "--protect-cert-id", "SAFE_OTA"])
            self.assertNotEqual(rc, 0)
            self.assertIn("nothing revoked", err)
            self.assertIn(expected, err)
            self.assertEqual(self.server.deleted_ids, [])

        # CLI-only escape hatch works for safe IDs, still enforces hand-made profile check.
        rc_bad, _, err_bad = self.run_cli(["revoke", "--id", "PROF1", "--allow-unprotected"])
        self.assertNotEqual(rc_bad, 0)
        self.assertIn("used by GJC Mobile Development", err_bad)
        self.assertEqual(self.server.deleted_ids, [])

        rc_ok, out_ok, err_ok = self.run_cli(["revoke", "--id", "CI1", "--allow-unprotected"])
        self.assertEqual(rc_ok, 0, err_ok)
        self.assertIn("revoked CI1", out_ok)
        self.assertEqual(self.server.deleted_ids, ["CI1"])

    def test_snapshot_and_revoke_new_before_after_keychain_diff(self) -> None:
        snap_path = os.path.join(self.tmpdir.name, "certs-before.json")
        # Before archive: OLD is on ASC + keychain; PRE_KC is already in keychain (not in ASC snapshot yet).
        self.server.certs = [
            cert_item("OLD", "DEVELOPMENT", "Old", self.c_old[0]),
            cert_item("DIST1", "IOS_DISTRIBUTION", "Dist", self.c_dist[0]),
        ]
        before_pems = [self.c_old[1], self.c_pre_kc[1]]

        rc, out, err = self.run_cli(["snapshot", "--out", snap_path], keychain_pems=before_pems)
        self.assertEqual(rc, 0, err)
        self.assertIn("1 development certificates on the account, 2 certificates in keychain", out)
        with open(snap_path, encoding="utf-8") as fh:
            snap = json.load(fh)
        self.assertEqual(snap["version"], 2)
        self.assertEqual(snap["developmentCertIds"], ["OLD"])
        self.assertEqual(
            set(snap["keychainDerSha256"]),
            {asc_certs.der_sha256(self.c_old[0]), asc_certs.der_sha256(self.c_pre_kc[0])},
        )

        # After archive:
        # - RUN: new ASC ID + added to keychain -> SHOULD BE REVOKED.
        # - OTHER: new ASC ID, NOT in keychain (concurrent runner) -> ignored.
        # - PRE_KC: new ASC ID, already in before-keychain -> ignored by before/after DER diff!
        # - OTA_NEW: new ASC ID + added to keychain, in --protect-cert-id -> skipped with log.
        # - PROF_NEW: new ASC ID + added to keychain, used by hand-made profile -> skipped with log.
        self.server.certs += [
            cert_item("RUN", "DEVELOPMENT", "This Run", self.c_run[0]),
            cert_item("OTHER", "DEVELOPMENT", "Concurrent", self.c_other[0]),
            cert_item("PRE_KC", "DEVELOPMENT", "Preexisting KC", self.c_pre_kc[0]),
            cert_item("OTA_NEW", "DEVELOPMENT", "Protected New", self.c_ota[0]),
            cert_item("PROF_NEW", "DEVELOPMENT", "Profile New", self.c_prof_new[0]),
        ]
        self.server.profiles = [{"id": "P1", "attributes": {"name": "GJC Mobile Development"}}]
        self.server.profile_certs = {"P1": [{"id": "PROF_NEW"}]}
        after_pems = before_pems + [self.c_run[1], self.c_ota[1], self.c_prof_new[1]]

        rc2, out2, err2 = self.run_cli(
            ["revoke-new", "--since", snap_path, "--protect-cert-id", "OTA_NEW"],
            keychain_pems=after_pems,
        )
        self.assertEqual(rc2, 0, err2)
        self.assertEqual(self.server.deleted_ids, ["RUN"])
        self.assertIn("revoked RUN", out2)
        self.assertIn("ignored OTHER", out2)
        self.assertIn("ignored PRE_KC", out2)
        self.assertIn("skipped OTA_NEW", out2)
        self.assertIn("protected by --protect-cert-id", out2)
        self.assertIn("skipped PROF_NEW", out2)
        self.assertIn("used by GJC Mobile Development", out2)

        # Re-running revoke-new is a clean no-op.
        self.server.deleted_ids.clear()
        rc3, out3, err3 = self.run_cli(
            ["revoke-new", "--since", snap_path, "--protect-cert-id", "OTA_NEW"],
            keychain_pems=after_pems,
        )
        self.assertEqual(rc3, 0, err3)
        self.assertEqual(self.server.deleted_ids, [])
        self.assertIn("no revocable development certificate", out3)

    def test_revoke_new_missing_certificate_content_fails_closed(self) -> None:
        snap_path = os.path.join(self.tmpdir.name, "certs-before.json")
        asc_certs.write_snapshot(snap_path, [], set())
        self.server.certs = [
            cert_item("RUN", "DEVELOPMENT", "This Run", self.c_run[0]),
            cert_item("NOCONTENT", "DEVELOPMENT", "Missing Content", None, include_content=False),
        ]

        rc, _, err = self.run_cli(
            ["revoke-new", "--since", snap_path, "--protect-cert-id", "OTA1"],
            keychain_pems=[self.c_run[1]],
        )
        self.assertNotEqual(rc, 0)
        self.assertIn("no certificate content for NOCONTENT", err)
        self.assertEqual(self.server.deleted_ids, [])

    def test_revoke_new_missing_snapshot_is_noop(self) -> None:
        missing = os.path.join(self.tmpdir.name, "does-not-exist.json")
        rc, out, err = self.run_cli(["revoke-new", "--since", missing])
        self.assertEqual(rc, 0, err)
        self.assertIn("no snapshot at", out)
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.server.deleted_ids, [])

    def test_revoke_new_rejects_legacy_v1_or_corrupt_snapshot(self) -> None:
        legacy = os.path.join(self.tmpdir.name, "legacy.json")
        with open(legacy, "w", encoding="utf-8") as fh:
            json.dump(["OLD"], fh)
        rc, _, err = self.run_cli(["revoke-new", "--since", legacy, "--protect-cert-id", "OTA1"])
        self.assertNotEqual(rc, 0)
        self.assertIn("invalid snapshot", err)
        self.assertEqual(self.server.requests, [])

        corrupt = os.path.join(self.tmpdir.name, "corrupt.json")
        with open(corrupt, "w", encoding="utf-8") as fh:
            fh.write("{not json")
        rc2, _, err2 = self.run_cli(["revoke-new", "--since", corrupt, "--protect-cert-id", "OTA1"])
        self.assertNotEqual(rc2, 0)
        self.assertIn("invalid snapshot", err2)
        self.assertEqual(self.server.requests, [])

    def test_partial_multi_revoke_error_handling(self) -> None:
        self.server.certs = [
            cert_item("CI1", "DEVELOPMENT", "Runner 1", self.c_ci1[0]),
            cert_item("CI2", "DEVELOPMENT", "Runner 2", self.c_ci2[0]),
            cert_item("CI3", "DEVELOPMENT", "Runner 3", self.c_ci3[0]),
        ]
        self.server.fail_delete_ids = {"CI2": 500}

        rc, out, err = self.run_cli(
            ["revoke", "--id", "CI1", "--id", "CI2", "--id", "CI3", "--protect-cert-id", "OTA1"]
        )
        self.assertEqual(rc, 1)
        self.assertEqual(self.server.deleted_ids, ["CI1", "CI3"])
        self.assertIn("revoked CI1", out)
        self.assertIn("revoked CI3", out)
        self.assertIn("failed to revoke CI2", err)
        self.assertIn("revoke summary: revoked=[CI1, CI3] failed=[CI2]", err)


if __name__ == "__main__":
    unittest.main()
