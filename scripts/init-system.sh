#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

if [ "$SSH_USER" != root ] && ! id -u "$SSH_USER" >/dev/null 2>&1; then
    useradd -m -s /bin/bash -- "$SSH_USER"
fi

if [ -n "${SSH_PWD:-}" ]; then
    printf 'root:%s\n' "$SSH_PWD" | chpasswd
    if [ "$SSH_USER" != root ]; then
        printf '%s:%s\n' "$SSH_USER" "$SSH_PWD" | chpasswd
    fi
else
    passwd -l root >/dev/null
    if [ "$SSH_USER" != root ]; then
        passwd -l "$SSH_USER" >/dev/null
    fi
fi

install -d -m 0755 /run/sshd /run/zvps
printf '%s ALL=(ALL) NOPASSWD:ALL\n' "$SSH_USER" > /etc/sudoers.d/zvps
chmod 0440 /etc/sudoers.d/zvps
