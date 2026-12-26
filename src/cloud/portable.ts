import { currentMember } from './api';

export function transfer(
  input: { file: File } | { id: string; revision?: number },
  progress: (status: string) => void,
) {
  const worker = new Worker(
    new URL('../../cloud/client/transfer.ts', import.meta.url),
    { type: 'module' },
  );
  return new Promise<string>((resolve, reject) => {
    worker.onerror = () => {
      reject(
        new Error(
          'Project conversion requires browser storage. Check available space and try again.',
        ),
      );
    };
    worker.onmessage = (
      event: MessageEvent<{
        status?: string;
        error?: string;
        imported?: { id: string; name: string };
        file?: File;
      }>,
    ) => {
      const reply = event.data;
      if (reply.status) {
        progress(reply.status);
        return;
      }
      if (reply.error) {
        reject(new Error(reply.error));
        return;
      }
      if (reply.imported) {
        resolve(reply.imported.name + ' is ready to open.');
        return;
      }
      if (reply.file) {
        const url = URL.createObjectURL(reply.file);
        const link = document.createElement('a');
        link.href = url;
        link.download = reply.file.name;
        link.click();
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 60000);
        resolve('Download ready');
      }
    };
    worker.postMessage({ ...input, memberId: currentMember() });
  }).finally(() => {
    worker.terminate();
  });
}
