# Local dashboard on the development PC

The Vue dev server is only the frontend. Its `/api` requests need the Express
gateway on TCP 3000, which forwards to the Python managers on TCP 3001–3004.
The autopilot manager receives real MAVLink on UDP 14571. No fake FC is started.

Install once from the ARK-OS directory:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install fastapi uvicorn python-multipart pymavlink psutil
npm install --prefix services/ark-ui-backend --ignore-scripts
npm install --prefix frontend
```

Run the complete local stack (stop any existing frontend on 8080 first):

```bash
bash scripts/run_local_dashboard.sh
```

Open http://127.0.0.1:8080/autopilot-page. Ctrl+C stops the processes launched by
this script. Logs are in `.local-dashboard/`. The HTTP servers bind to loopback;
the MAVLink receiver binds UDP 14571 on all interfaces to accept FC Ethernet.

## Direct Ethernet from PX4

On this PC Ethernet is `enp2s0`, PC `10.41.10.1/24`, FC `10.41.10.2`.
The observed existing PX4 UDP instance listens on 14600, sends to 14557, and
reports TX errors. Local UDP 14557 belongs to flight-log-downloader. Leave that
link in place and use a separate MAVLink instance for this dashboard.

In QGroundControl's MAVLink Console on the FC:

```text
mavlink start -u 14602 -o 14571 -t 10.41.10.1 -m onboard -r 20000
mavlink status
```

Use `onboard`: this FC firmware rejects `-m normal` (its CLI lists
`onboard`, `minimal`, `custom`, etc.). This adds a runtime stream. It does not persist across FC reboot. Run it only
once per boot; inspect `mavlink status` before adding another instance.
The dashboard seeds the UDP peer `10.41.10.2:14602` and sends a GCS probe
from local UDP 14571. In the observed setup incoming telemetry started only
after this outbound probe (consistent with stateful filtering). Override the
peer with `ARK_FC_IP` and `ARK_FC_PORT` when the FC address/port changes.
Set `ARK_FC_IP=` (empty) to disable the probe.
The dashboard replies to the sender's UDP 14602. No MAVLink router or USB
ownership change is needed. This setup does not fix the separate 14600 link.

Verify through the frontend proxy:

```bash
curl -s http://127.0.0.1:8080/api/autopilot/details
curl -s http://127.0.0.1:8080/api/system/info
```

`mavlink_connected: true` and advancing `last_heartbeat` prove live telemetry.
`device_connected` is ARK USB detection and may be false for an Ethernet FC.
The UI therefore uses heartbeat status independently of USB detection.

To use an existing routed feed instead, override the receiver explicitly:

```bash
ARK_MAVLINK_CONNECTION=udpin:0.0.0.0:14571 bash scripts/run_local_dashboard.sh
```

## Scope

This runs the source checkout on generic Linux; it does not install an ARK
arm64 image or systemd units. The Services list can be empty without installed
ARK manifests. Video, Flight Review and Logloader are not launched here.
ARK-specific GPIO reset and firmware upload require the supported ARK hardware
and deployment; this local setup qualifies telemetry display only.

## Verified on 2026-10-26

After restarting the local stack, two API samples confirmed connected PX4
1.18.0, git hash `e17d81af21`, and advancing heartbeat timestamps over Ethernet.
USB detection remains false, as expected for this MAVLink connection. Battery
fields reported the SYS_STATUS unknown sentinels (65535 mV, -1 cA, -1 percent),
so the UI displays battery telemetry unavailable instead of a false 65.535 V.
The seeded-peer loopback check, Vue lint, shell syntax and diff checks passed.

## PX4 flight log downloader in the ARK frontend

Open http://127.0.0.1:8080/logs-page and select **PX4 Downloader** (the default).
It displays the flight-log-downloader service's own heartbeat/armed/logging-component state,
current transfer, catalog, automatic queue and manual requests. Refresh and
Download/Resume use the service's existing queue and safety guards. **Save to
computer** downloads an already completed local file through the gateway.
The original ARK uploader remains under **ARK Logloader**.

The gateway maps `/api/flight-logs/*` to the downloader Unix socket; it never
opens another MAVLink port. The default is `~/flight_logs/.flight-log.sock` for
the gateway user. Both processes must run as the same user to access this
private socket. A custom `computer.output_dir` in
`/etc/flight-log-monitor/param.yaml` is picked up when the gateway starts
(`FLIGHT_LOG_PARAM_FILE` selects another file). To override it:

```bash
FLIGHT_LOG_SOCKET=/absolute/output/path/.flight-log.sock bash scripts/run_local_dashboard.sh
```

When updating a running checkout, the Vue dev server reloads the page, but the
Node gateway must also restart to load `flightLogs.js`. This integration does
not require the terminal dashboard or `flight-log-monitor.service` to run.
Existing ARK System/Connections pages continue to provide host/network metrics.

Catalog status is based on saved metadata plus local file size/header checks;
it does not rehash large files once per second. The downloader owns source
verification and only records `VERIFIED` after a successful source CRC match.
The gateway preserves `VERIFICATION_FAILED` and its error text. Missing service
or heartbeat is displayed as unavailable, without substituting telemetry from
the separate ARK autopilot manager connection on UDP 14571.

Validation:

```bash
node --test services/ark-ui-backend/flightLogs.test.js
npm --prefix frontend run lint -- --no-fix
npm --prefix frontend run build
```

The HTTP bridge tests use a temporary Unix socket and files, including an
unresponsive backend, source verification failure, bad ULog header and paths
outside the output directory. No physical flight controller is required.


PX4's SYS_STATUS logging enabled bit describes component health/presence rather
than an active file writer. The Logs page labels it as component enabled, with
recording state unknown. Download admission uses per-file size stability and
post-transfer source metadata/CRC checks. A closed log can be downloaded while
the logging component remains enabled.
