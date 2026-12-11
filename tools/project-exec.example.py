#!/usr/bin/python3
"""Ejemplo de helper root para project_exec: operaciones fijas de UN proyecto,
sin shell/SQL/rutas proporcionadas por agentes.

Plantilla: sustituye los marcadores __...__ por los valores del proyecto, revisa
el resultado y entrégalo al instalador con
    sudo ./install.sh ... --project-exec-helper /ruta/al/helper-revisado.py \
                          --project-executors /ruta/a/project-executors.json
que lo deja en /usr/local/sbin/codex-v7-project-exec (root:root 0755) con su
regla de sudoers. Con los marcadores sin sustituir se niega a ejecutar nada.
El release revisado (BASE/release + BASE/manifest.json con sha256 por archivo)
lo prepara el administrador, propiedad root y sin escritura para nadie más.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import urllib.request

PROJECT = '__PROJECT_ID__'        # proj-<uuid> del proyecto en codex-web
AGENT = '__AGENT_ID__'            # agent-<uuid> del especialista autorizado
BASE = Path('/opt/codex-web-project-exec/__RELEASE__')
SERVICE = '__SERVICE__.service'   # servicio systemd que despliega el release
RUNTIME = Path('__RUNTIME_DIR__')  # carpeta donde queda instalado el producto
RUNTIME_ENV = RUNTIME / '.config' / '__APP__.env'  # contiene PORT=30xx
HEALTH_PATH = '/__APP__/'
# Acción de project_exec -> argumento del instalador del release.
OPERATIONS = {'preflight': 'preflight', 'install': 'init', 'publish': 'install-proxy', 'start': 'up'}


def main():
    if os.geteuid() != 0 or len(sys.argv) != 4:
        return 64
    if '__' in PROJECT + AGENT + str(BASE):
        print('project_exec: helper de ejemplo sin configurar', file=sys.stderr)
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
        service = subprocess.run(['/usr/bin/systemctl', 'is-active', SERVICE], capture_output=True, text=True)
        data = {'uid': os.geteuid(), 'service': service.stdout.strip(), 'runtime': RUNTIME.is_dir()}
        config = RUNTIME_ENV
        if config.is_file() and not config.is_symlink():
            match = re.search(r'^PORT=(30[0-9]{2})$', config.read_text(), re.M)
            if match and 3022 <= int(match[1]) <= 3099:
                try:
                    with urllib.request.urlopen('http://127.0.0.1:' + match[1] + HEALTH_PATH, timeout=10) as response:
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
