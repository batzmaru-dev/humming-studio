import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// サーバーの処理を、本番の外部サービスにつながずに試すための設定。
// データベースはテストの中だけで動く使い捨ての Postgres(PGlite)、ストレージは記録するだけの差し替え。
export default defineConfig({
	test: { include: ['tests/**/*.test.ts'], environment: 'node' },
	resolve: {
		alias: {
			'$env/dynamic/private': at('./tests/shims/env.ts'),
			'@neondatabase/serverless': at('./tests/shims/neon.ts'),
			'@vercel/blob': at('./tests/shims/blob.ts'),
			$lib: at('./src/lib')
		}
	}
});
