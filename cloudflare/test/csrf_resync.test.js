// Si la cookie csrftoken queda desfasada de la sesión, /api/auth/yo/ y /api/auth/csrf/ la vuelven a alinear
// con el token de la sesión, en vez de dejar todas las acciones con «CSRF inválido».
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { crearD1 } from './helpers/d1.js';
import { makePasswordHash } from '../scripts/provision-user.mjs';

const valor = (res, nombre) => res.headers.getSetCookie().find((c) => c.startsWith(nombre + '='))?.split(';')[0].split('=')[1];

test('csrf y yo devuelven el token de la sesión; con él vuelven a funcionar las acciones', async () => {
  const { db, env } = crearD1();
  db.prepare('INSERT INTO users(username, password_hash, role, active) VALUES(?, ?, ?, 1)')
    .run('vendedor-prueba', await makePasswordHash('Clave-Segura-123!'), 'Vendedor');
  const login = await worker.fetch(new Request('https://analyzer.example/api/auth/entrar/', {
    method: 'POST', headers: { cookie: 'csrftoken=abc', 'x-csrftoken': 'abc', 'content-type': 'application/json' },
    body: JSON.stringify({ usuario: 'vendedor-prueba', clave: 'Clave-Segura-123!' }),
  }), env);
  const sesion = valor(login, 'sessionid'), bueno = valor(login, 'csrftoken');
  const post = (csrf) => worker.fetch(new Request('https://analyzer.example/api/listas/manual/', {
    method: 'POST', headers: { cookie: `sessionid=${sesion}; csrftoken=${csrf}`, 'x-csrftoken': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ texto: '' }),
  }), env);
  assert.equal((await post('desfasado')).status, 403);
  const csrf = await worker.fetch(new Request('https://analyzer.example/api/auth/csrf/', { headers: { cookie: `sessionid=${sesion}; csrftoken=desfasado` } }), env);
  assert.equal(valor(csrf, 'csrftoken'), bueno);
  const yo = await worker.fetch(new Request('https://analyzer.example/api/auth/yo/', { headers: { cookie: `sessionid=${sesion}; csrftoken=desfasado` } }), env);
  assert.equal(valor(yo, 'csrftoken'), bueno);
  assert.notEqual((await post(bueno)).status, 403);
});

test('sin sesión, csrf sigue entregando un token nuevo para iniciar sesión', async () => {
  const { env } = crearD1();
  const r = await worker.fetch(new Request('https://analyzer.example/api/auth/csrf/'), env);
  assert.match(valor(r, 'csrftoken'), /^[0-9a-f]{48}$/);
});
