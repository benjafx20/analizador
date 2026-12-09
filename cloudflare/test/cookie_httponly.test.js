// La cookie de sesión (sessionid) debe salir con HttpOnly; la de CSRF no, porque el frontend la lee.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { crearD1 } from './helpers/d1.js';
import { makePasswordHash } from '../scripts/provision-user.mjs';

test('login entrega sessionid con HttpOnly y csrftoken legible por el frontend; logout también la borra con HttpOnly', async () => {
  const { db, env } = crearD1();
  db.prepare('INSERT INTO users(username, password_hash, role, active) VALUES(?, ?, ?, 1)')
    .run('vendedor-prueba', await makePasswordHash('Clave-Segura-123!'), 'Vendedor');
  const login = await worker.fetch(new Request('https://analyzer.example/api/auth/entrar/', {
    method: 'POST',
    headers: { cookie: 'csrftoken=abc', 'x-csrftoken': 'abc', 'content-type': 'application/json' },
    body: JSON.stringify({ usuario: 'vendedor-prueba', clave: 'Clave-Segura-123!' }),
  }), env);
  assert.equal(login.status, 200);
  const cookies = login.headers.getSetCookie();
  const sesion = cookies.find((c) => c.startsWith('sessionid='));
  const csrf = cookies.find((c) => c.startsWith('csrftoken='));
  assert.match(sesion, /; HttpOnly/);
  assert.match(sesion, /; Secure/);
  assert.match(sesion, /SameSite=Lax/);
  assert.doesNotMatch(csrf, /HttpOnly/i);

  const token = sesion.split(';')[0].split('=')[1];
  const csrfValor = csrf.split(';')[0].split('=')[1];
  const yo = await worker.fetch(new Request('https://analyzer.example/api/auth/yo/', { headers: { cookie: `sessionid=${token}; csrftoken=${csrfValor}` } }), env);
  assert.equal(yo.status, 200, 'la sesión sigue funcionando con la cookie HttpOnly');

  const salir = await worker.fetch(new Request('https://analyzer.example/api/auth/salir/', {
    method: 'POST', headers: { cookie: `sessionid=${token}; csrftoken=${csrfValor}`, 'x-csrftoken': csrfValor },
  }), env);
  assert.equal(salir.status, 200);
  assert.match(salir.headers.getSetCookie().find((c) => c.startsWith('sessionid=')), /Max-Age=0.*HttpOnly/);
});
