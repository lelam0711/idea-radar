// Invoke the picker synchronously from the click, keep only one picker open,
// and update the destination before optional browser-storage persistence.
export function createOutputDirectoryChooser({ pick, persist, read, selected, busy = () => {} }) {
  let pending = null;
  let revision = 0;
  return {
    choose(...args) {
      if (pending) return pending;
      const version = ++revision;
      let result;
      try { result = pick(...args); } catch (error) { return Promise.reject(error); }
      busy(true);
      pending = (async () => {
        try {
          const handle = await result;
          selected(handle);
          try { await persist(handle); return { handle }; }
          catch (storageError) { return { handle, storageError }; }
        } finally {
          if (revision === version) { pending = null; busy(false); }
        }
      })();
      return pending;
    },
    async restore() {
      const version = revision;
      try {
        const handle = await read();
        if (handle && version === revision) selected(handle);
      } catch { /* An unavailable browser store must not prevent a new choice. */ }
    },
  };
}

export function directoryPickerError(error) {
  if (error?.name === "AbortError") return "Chưa đổi thư mục. Lựa chọn cũ được giữ nguyên.";
  if (/already active/i.test(error?.message || "")) return "Hộp chọn thư mục đang mở. Hãy chọn thư mục và bấm Select Folder, hoặc đóng hộp đó trước khi thử lại.";
  if (error?.name === "SecurityError") return "Chrome chưa mở được hộp chọn. Hãy mở tab Idea Radar rồi bấm Chọn / đổi thư mục trực tiếp.";
  if (error?.name === "NotAllowedError") return "Chưa được cấp quyền cho thư mục mới. Thư mục cũ được giữ nguyên.";
  return error?.message || "Không đổi được thư mục lưu PNG.";
}
