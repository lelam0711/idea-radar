// In-app folder browsing deliberately avoids Windows shell/thumbnail handlers.
export function chooseOutputFolder({ api, initialPath = '', focusPath = false }) {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'output-folder-dialog';
    dialog.setAttribute('aria-label', 'Chọn thư mục lưu PNG');
    dialog.innerHTML = `<h3>Chọn thư mục lưu PNG</h3><p>Duyệt thư mục ngay trong Idea Radar, hoặc dán đường dẫn đầy đủ.</p><form class="output-folder-path"><input aria-label="Đường dẫn thư mục" autocomplete="off"><button type="submit">Mở thư mục</button></form><div class="output-folder-toolbar"><button type="button" data-up>Lên một cấp</button><span data-current></span></div><div class="output-folder-list" aria-label="Thư mục con"></div><p data-error role="status"></p><div class="output-folder-footer"><button type="button" data-cancel>Hủy</button><button type="button" data-use>Dùng thư mục này</button></div>`;
    const createToggle = document.createElement('button'); createToggle.type = 'button';
    createToggle.textContent = 'Tạo thư mục mới'; createToggle.disabled = true;
    createToggle.setAttribute('aria-expanded', 'false');
    dialog.querySelector('.output-folder-toolbar').after(createToggle);
    const createForm = document.createElement('form'); createForm.className = 'output-folder-create'; createForm.hidden = true;
    createForm.innerHTML = '<label>Tên thư mục mới<input aria-label="Tên thư mục mới" autocomplete="off" maxlength="255" required></label><button type="submit">Tạo và mở</button><small>Thư mục được tạo bên trong thư mục đang mở. Hủy hộp chọn không xóa thư mục đã tạo.</small>';
    createToggle.after(createForm);
    const nameInput = createForm.querySelector('input');
    const input = dialog.querySelector('.output-folder-path input'); input.value = initialPath;
    const list = dialog.querySelector('.output-folder-list');
    const error = dialog.querySelector('[data-error]');
    const use = dialog.querySelector('[data-use]');
    let closed = false, parent = null, currentPath = null, sequence = 0, saving = false, creating = false;
    function close(value) {
      if (closed) return;
      closed = true; sequence++;
      dialog.close(); dialog.remove();
      if (value) resolve(value);
      else reject(Object.assign(new Error('Đã hủy chọn thư mục.'), { name: 'AbortError' }));
    }
    async function browse(path) {
      if (creating || saving) return;
      const token = ++sequence;
      currentPath = null;
      createToggle.disabled = true;
      error.textContent = 'Đang đọc danh sách thư mục…';
      try {
        const result = await api('/v1/output-downloads/browse', { path: path || null });
        if (closed || token !== sequence) return;
        input.value = result.path; currentPath = result.path; parent = result.parent;
        createToggle.disabled = false;
        dialog.querySelector('[data-current]').textContent = result.path;
        dialog.querySelector('[data-up]').disabled = !parent;
        list.replaceChildren();
        for (const entry of result.entries) {
          const button = document.createElement('button'); button.type = 'button';
          button.textContent = `📁 ${entry.name}`;
          button.addEventListener('click', () => void browse(entry.path));
          list.appendChild(button);
        }
        if (!result.entries.length) list.textContent = 'Không có thư mục con. Bạn có thể chọn thư mục hiện tại.';
        error.textContent = '';
      } catch (failure) { if (!closed && token === sequence) error.textContent = failure.message; }
    }
    createToggle.addEventListener('click', () => {
      createForm.hidden = !createForm.hidden;
      createToggle.setAttribute('aria-expanded', String(!createForm.hidden));
      if (!createForm.hidden) nameInput.focus();
    });
    createForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (creating || saving || !currentPath) return;
      creating = true; use.disabled = true; createToggle.disabled = true;
      const submit = createForm.querySelector('button'); submit.disabled = true;
      error.textContent = 'Đang tạo thư mục…';
      try {
        const result = await api('/v1/output-downloads/mkdir', { parent: currentPath, name: nameInput.value });
        if (closed) return;
        nameInput.value = ''; createForm.hidden = true; createToggle.setAttribute('aria-expanded', 'false');
        creating = false;
        await browse(result.path);
      } catch (failure) { if (!closed) error.textContent = failure.message; }
      finally { creating = false; use.disabled = false; createToggle.disabled = !currentPath; submit.disabled = false; }
    });
    dialog.querySelector('form').addEventListener('submit', event => { event.preventDefault(); void browse(input.value); });
    dialog.querySelector('[data-up]').addEventListener('click', () => { if (parent) void browse(parent); });
    dialog.querySelector('[data-cancel]').addEventListener('click', () => {
      if (saving) void api('/v1/output-downloads/cancel', {}).catch(() => {});
      close();
    });
    dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.querySelector('[data-cancel]').click(); });
    use.addEventListener('click', async () => {
      if (saving || creating || !input.value.trim()) return;
      saving = true; use.disabled = true; error.textContent = 'Đang lưu thư mục…';
      try {
        const result = await api('/v1/output-downloads/folder', { path: input.value });
        if (!closed) close(result.folder);
      } catch (failure) { if (!closed) error.textContent = failure.message; }
      finally { saving = false; use.disabled = false; }
    });
    document.body.appendChild(dialog); dialog.showModal();
    void browse(initialPath);
    if (focusPath) { input.focus(); input.select(); }
  });
}
