#!/usr/bin/env python3
"""Puente de terminal para el modo editor.

Abre una pseudo-terminal con el shell del usuario en la carpeta indicada y
copia bytes en ambos sentidos: stdin -> terminal, terminal -> stdout. Por el
descriptor 3 llegan ordenes de control en lineas JSON: {"cols":N,"rows":M}
para redimensionar. Asi Node no necesita modulos nativos (node-pty).

Uso: pty-puente.py <carpeta> <columnas> <filas>
"""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def tam(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', max(1, rows), max(1, cols), 0, 0))
    except OSError:
        pass


def main():
    carpeta, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    shell = os.environ.get('SHELL') or '/bin/bash'
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.chdir(carpeta)
        except OSError:
            pass
        env = dict(os.environ, TERM='xterm-256color', COLORTERM='truecolor')
        os.execvpe(shell, [shell, '-l'], env)
    tam(fd, cols, rows)
    os.kill(pid, signal.SIGWINCH)

    control = 3
    resto = b''
    entradas = [0, fd, control]
    while True:
        try:
            listos, _, _ = select.select(entradas, [], [])
        except InterruptedError:
            continue
        if fd in listos:
            try:
                datos = os.read(fd, 65536)
            except OSError:
                datos = b''
            if not datos:
                break
            os.write(1, datos)
        if 0 in listos:
            datos = os.read(0, 65536)
            if not datos:
                break
            os.write(fd, datos)
        if control in listos:
            datos = os.read(control, 4096)
            if not datos:
                entradas.remove(control)
                continue
            resto += datos
            while b'\n' in resto:
                linea, resto = resto.split(b'\n', 1)
                try:
                    o = json.loads(linea)
                    tam(fd, int(o['cols']), int(o['rows']))
                    os.kill(pid, signal.SIGWINCH)
                except (ValueError, KeyError, OSError):
                    pass
    # Al cerrarse la pestaña: colgar el shell y todo lo que lanzo.
    for sen in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sen)
        except OSError:
            pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass


if __name__ == '__main__':
    main()
