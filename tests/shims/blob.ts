// @vercel/blob の差し替え。実際には何も消さず、消そうとした URL を記録する
export const deleted: string[] = [];
/** この URL を消そうとすると失敗させる(失敗時の扱いを試すため) */
export const failFor = new Set<string>();

export async function del(url: string | string[]): Promise<void> {
	for (const u of Array.isArray(url) ? url : [url]) {
		if (failFor.has(u)) throw new Error('blob delete failed (test)');
		deleted.push(u);
	}
}

export async function put(): Promise<never> {
	throw new Error('put is not available in tests');
}

export function resetBlob(): void {
	deleted.length = 0;
	failFor.clear();
}
