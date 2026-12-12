import { useId, useState } from 'react';
import type { Auth } from './session';

const MAX_CREDENTIAL_BYTES = 16_384;
const MAX_KEY_BYTES = 128 * 1024;

export type AuthMethod = Auth['type'];
const encoder = new TextEncoder();

export function credentialLoader(form: FormData, method: AuthMethod): () => Promise<Auth> {
  const password = String(form.get('password') ?? '');
  const passphrase = String(form.get('passphrase') ?? '') || null;
  const file = form.get('privateKey');
  if (method === 'password' && !password) throw new Error('请输入 SSH 密码。');
  if (encoder.encode(method === 'password' ? password : passphrase ?? '').length > MAX_CREDENTIAL_BYTES) {
    throw new Error('密码或密钥口令不能超过 16 KiB。');
  }
  if (method === 'password') return async () => ({ type: 'password', password });
  if (!(file instanceof File) || !file.size || file.size > MAX_KEY_BYTES) {
    throw new Error('请选择非空且不超过 128 KiB 的私钥文件。');
  }
  return async () => {
    let key: string;
    try {
      key = await file.text();
    } catch {
      throw new Error('无法读取私钥文件，请重新选择后再试。');
    }
    if (encoder.encode(key).length > MAX_KEY_BYTES) throw new Error('私钥文本超过 128 KiB。');
    return { type: 'privateKey', key, passphrase };
  };
}

export function AuthMethods({ value, change }: { value: AuthMethod; change: (method: AuthMethod) => void }) {
  return <fieldset className="auth-options">
    <legend>认证方式</legend>
    <div className="segmented">
      <label><input type="radio" name="method" checked={value === 'password'} onChange={() => change('password')} /><span>密码</span></label>
      <label><input type="radio" name="method" checked={value === 'privateKey'} onChange={() => change('privateKey')} /><span>私钥</span></label>
    </div>
  </fieldset>;
}

export function CredentialFields({ method, required = true }: { method: AuthMethod; required?: boolean }) {
  const [fileName, setFileName] = useState('');
  const keyLimit = useId();
  if (method === 'password') {
    return <label>密码<input name="password" type="password" autoComplete="off" required={required} maxLength={MAX_CREDENTIAL_BYTES} placeholder="输入 SSH 密码" /></label>;
  }
  return <div className="key-fields">
    <label>私钥文件<span className="file-picker"><input name="privateKey" type="file" required={required} aria-describedby={keyLimit} onChange={(event) => {
      setFileName(event.target.files?.[0]?.name ?? '');
    }} /><span className="file-button">选择文件</span><span className="file-name">{fileName || '未选择文件'}</span></span></label>
    <p id={keyLimit} className="hint">最大 128 KiB，仅在连接或明确保存凭据时读取。</p>
    <label>私钥口令 <span className="optional">可选</span><input name="passphrase" type="password" autoComplete="off" maxLength={MAX_CREDENTIAL_BYTES} placeholder="未设置口令可留空" /></label>
  </div>;
}
