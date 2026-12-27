# TEST ONLY: a machine with systemd as PID 1 for testing deploy/cloud/setup-ubuntu.sh.
#   debian:13    = an Instabox Linux machine (their agent-browser template is Debian 13 with systemd)
#   ubuntu:24.04 = a VPS
# Started without /sbin/init (e.g. "sleep infinity"), the same image is a machine without systemd.
ARG BASE=debian:13
FROM ${BASE}
ENV container=docker
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus ca-certificates curl sudo procps \
 && rm -rf /var/lib/apt/lists/* \
 && systemctl mask getty.target console-getty.service systemd-firstboot.service systemd-udevd.service systemd-udev-trigger.service \
 && mkdir -p /data/home
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
