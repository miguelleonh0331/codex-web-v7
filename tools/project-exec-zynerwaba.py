#!/usr/bin/python3
"""Operaciones fijas de Zynerwaba, sin shell/SQL/rutas proporcionadas por agentes."""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import urllib.request

PROJECT = 'proj-066f5148-e6d5-488d-a5b2-b6d553404d18'
AGENT = 'agent-c0ee6b4e-8ff9-4513-aa35-9c5cb8a43758'
BASE = Path('/opt/codex-web-project-exec/zynerwaba')
OPERATIONS = {'preflight': 'preflight', 'install': 'init', 'publish': 'install-proxy', 'start': 'up'}


def main():
    if os.geteuid() != 0 or len(sys.argv) != 4:
        return 64
    project, agent, action = sys.argv[1:]
    if project != PROJECT or agent != AGENT or action not in {*OPERATIONS, 'status'}:
        return 64
    # El administrador publica la copia revisada, nunca un script editable del especialista.
    for path in [BASE, *BASE.parents]:
        s = path.lstat()
        if stat.S_ISLNK(s.st_mode) or s.st_uid != 0 or s.st_mode & 0o022:
            raise RuntimeError('Propietario o permisos inseguros en el ejecutor')
    if action == 'status':
        service = subprocess.run(['/usr/bin/systemctl', 'is-active', 'zynervox-whatsapp.service'], capture_output=True, text=True)
        data = {'uid': os.geteuid(), 'service': service.stdout.strip(), 'runtime': Path('/opt/zynervox-whatsapp').is_dir()}
        config = Path('/opt/zynervox-whatsapp/.config/zynerwaba.env')
        if config.is_file() and not config.is_symlink():
            match = re.search(r'^PORT=(30[0-9]{2})$', config.read_text(), re.M)
            if match and 3022 <= int(match[1]) <= 3099:
                try:
                    with urllib.request.urlopen('http://127.0.0.1:' + match[1] + '/zynerwaba/', timeout=10) as response:
                        data['http'] = response.status
                except Exception:
                    data['http'] = 'unavailable'
        print(json.dumps(data))
        return 0
    with (BASE / 'operation.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        release = BASE / 'release'
        # Comprobar el manifiesto también detecta modificaciones accidentales del release.
        import hashlib
        manifest = json.loads((BASE / 'manifest.json').read_text())
        for name, digest in manifest.items():
            p = release / name
            s = p.lstat()
            if p.is_symlink() or s.st_uid != 0 or s.st_mode & 0o022 or hashlib.sha256(p.read_bytes()).hexdigest() != digest:
                raise RuntimeError('El release revisado ha cambiado: ' + name)
        env = {'PATH': '/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LANG': 'C.UTF-8',
               'npm_config_ignore_scripts': 'true', 'npm_config_audit': 'false', 'npm_config_fund': 'false'}
        return subprocess.run(['/bin/bash', str(release / 'installer/whatsapp.sh'), OPERATIONS[action]],
                              cwd=release, env=env, timeout=580).returncode


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print('project_exec: ' + str(error), file=sys.stderr)
        sys.exit(1)
