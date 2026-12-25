'use strict';
// apiKeyHelper de Claude Code: escribe la clave de una cuenta por API key.
// El CLI la pide asi y no la pone en el entorno de los comandos que lanza el agente.
process.stdout.write(JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).clave);
