import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createPortal } from './portal.ts';
import { sampleCatalog } from './sample-catalog.ts';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT должен быть числом от 1 до 65535');
const publicOrigin = process.env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`;
if (process.env.NODE_ENV === 'production' && !publicOrigin.startsWith('https://')) {
  throw new Error('Для рабочего развёртывания требуется PUBLIC_ORIGIN с HTTPS и обратный прокси с TLS');
}
const databasePath = resolve(process.env.DATABASE_PATH ?? '.runtime/portal.sqlite');
await mkdir(dirname(databasePath), { recursive: true });
const password = process.env.PORTAL_ADMIN_PASSWORD;
const exchangeLogin = process.env.UNF_EXCHANGE_LOGIN;
const exchangePassword = process.env.UNF_EXCHANGE_PASSWORD;
if (Boolean(exchangeLogin) !== Boolean(exchangePassword)) {
  throw new Error('Для приёма сеанса обмена задайте вместе UNF_EXCHANGE_LOGIN и UNF_EXCHANGE_PASSWORD');
}
const server = await createPortal({
  databasePath,
  publicOrigin,
  catalog: exchangeLogin ? [] : sampleCatalog,
  ...(password ? { admin: { login: process.env.PORTAL_ADMIN_LOGIN ?? 'operator', password } } : {}),
  ...(exchangeLogin && exchangePassword ? { exchange: { credentials: { login: exchangeLogin, password: exchangePassword } } } : {}),
});
server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
  console.log(`B2B-каталог: ${publicOrigin}`);
  console.log('Вход сотрудника: /login. Управление доступом: /access.');
  if (exchangeLogin) console.log('Обмен каталогом УНФ: /1c_exchange.php. Подтверждён CommerceML 2.08.');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
