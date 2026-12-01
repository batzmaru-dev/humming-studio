// $env/dynamic/private の差し替え。外部サービス(提携先・配信サーバー・Slack)は未設定にしておく
export const env: Record<string, string | undefined> = {
	DATABASE_URL: 'pglite://test'
};
