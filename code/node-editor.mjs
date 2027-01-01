// Keep temporary, invalid input in the draft. The editor never mutates a run.
export function drawNodeEditor({
  $,
  make,
  providerSettings,
  customDraft,
  selectedNode,
  customChanged,
  renderCustomEditor,
  running,
  document,
  Option,
}) {
  const picker = $('node-picker');
  picker.replaceChildren(...customDraft.nodes.map((n) => new Option(n.name + ' (' + n.id + ')', n.id)));
  picker.value = selectedNode;
  const box = $('custom-nodes');
  box.replaceChildren();
  const demoLabel = make('label'),
    demoCheck = make('input');
  demoCheck.type = 'checkbox';
  demoCheck.checked = $('demo').checked && !!customDraft.forceRevisionDemo;
  demoCheck.disabled = running || !$('demo').checked;
  demoCheck.onchange = () => {
    customDraft.forceRevisionDemo = demoCheck.checked;
    customChanged();
  };
  demoLabel.append(demoCheck, document.createTextNode(' 离线首轮审查拒绝，演示返工（真实模式关闭）'));
  box.append(demoLabel);
  for (const n of customDraft.nodes) {
    const card = make('div', undefined, 'custom-card'),
      head = make('div', undefined, 'toolbar');
    card.dataset.id = n.id;
    card.hidden = n.id !== selectedNode;
    head.append(make('b', n.id));
    const remove = make('button', '删除节点');
    remove.disabled = customDraft.nodes.length <= 2;
    remove.onclick = () => {
      if (customDraft.nodes.length <= 2) return;
      customDraft.nodes = customDraft.nodes.filter((x) => x.id !== n.id);
      for (const x of customDraft.nodes) {
        x.dependsOn = x.dependsOn.filter((id) => id !== n.id);
        if (x.retryTarget === n.id) x.retryTarget = '';
      }
      renderCustomEditor();
      customChanged();
    };
    head.append(remove);
    card.append(head);
    function field(label, key, tag = 'input') {
      const wrap = make('label', label),
        input = make(tag);
      input.value = n[key] || '';
      input.maxLength = key === 'prompt' ? 6000 : key === 'model' ? 200 : 80;
      if (key === 'model') {
        input.dataset.modelField = 'true';
        const provider = n.provider || $('provider').value;
        const info = providerSettings[provider];
        input.placeholder =
          provider === $('provider').value ? '跟随全局模型' : info?.model || '输入模型 ID';
        const list = make('datalist');
        list.id = 'node-models-' + n.id;
        for (const id of info?.models || []) list.append(new Option(id, id));
        input.setAttribute('list', list.id);
        wrap.append(list);
      }
      if (tag === 'textarea') input.rows = 3;
      input.oninput = () => {
        n[key] = input.value;
        if (key === 'name')
          picker.replaceChildren(
            ...customDraft.nodes.map((x) => new Option(x.name + ' (' + x.id + ')', x.id))
          );
        picker.value = n.id;
        customChanged(input);
      };
      wrap.append(input);
      return wrap;
    }
    const fields = make('div', undefined, 'custom-fields');
    fields.append(field('节点名称', 'name'), field('Agent 角色', 'role'));
    card.append(fields, field('节点系统提示词', 'prompt', 'textarea'));
    function choice(label, key, values) {
      const wrap = make('label', label),
        select = make('select');
      if (key === 'provider') select.dataset.modelProvider = 'true';
      for (const [v, label] of values) select.add(new Option(label, v));
      select.value = n[key] || '';
      select.onchange = () => {
        if (select.value) n[key] = select.value;
        else delete n[key];
        if (key === 'provider') {
          delete n.model;
          renderCustomEditor();
        }
        customChanged();
      };
      wrap.append(select);
      return wrap;
    }
    const models = make('div');
    models.append(
      choice('模型服务商', 'provider', [
        ['', '跟随全局'],
        ...Object.entries(providerSettings).map(([id, info]) => [id, info.name]),
      ]),
      field('模型名（选填）', 'model')
    );
    const modelSummary = make('p', '', 'small');
    modelSummary.dataset.modelSummary = 'true';
    card.append(
      models, modelSummary,
      choice('输入上下文', 'context', [
        ['', '全部上游'],
        ['direct', '只传直接上游'],
      ])
    );
    const typeLabel = make('label', '节点类型'),
      type = make('select');
    type.add(new Option('普通 Agent', 'agent'));
    type.add(new Option('审查分支（JSON决策）', 'review'));
    type.value = n.type;
    type.onchange = () => {
      n.type = type.value;
      if (n.type === 'review') {
        n.retryTarget = n.dependsOn[0] || '';
        n.maxRounds = 3;
      } else {
        delete n.retryTarget;
        delete n.maxRounds;
      }
      renderCustomEditor();
      customChanged();
    };
    typeLabel.append(type);
    card.append(typeLabel, make('p', '上游依赖（可多选）', 'small'));
    const deps = make('div', undefined, 'custom-deps');
    for (const other of customDraft.nodes.filter((x) => x.id !== n.id)) {
      const label = make('label'),
        check = make('input');
      check.type = 'checkbox';
      check.checked = n.dependsOn.includes(other.id);
      check.onchange = () => {
        n.dependsOn = check.checked
          ? [...n.dependsOn, other.id]
          : n.dependsOn.filter((id) => id !== other.id);
        customChanged();
      };
      label.append(check, document.createTextNode(' ' + other.name + ' (' + other.id + ')'));
      deps.append(label);
    }
    card.append(deps);
    if (n.type === 'review') {
      const label = make('label', '拒绝时返工到上游节点'),
        target = make('select');
      target.add(new Option('选择返工目标', ''));
      for (const other of customDraft.nodes.filter((x) => x.id !== n.id))
        target.add(new Option(other.name + ' (' + other.id + ')', other.id));
      target.value = n.retryTarget;
      target.onchange = () => {
        n.retryTarget = target.value;
        customChanged();
      };
      label.append(target);
      card.append(label);
      const rounds = make('label', '最多审查轮数（1至5）'),
        input = make('input');
      input.type = 'number';
      input.min = 1;
      input.max = 5;
      input.value = n.maxRounds;
      input.onchange = () => {
        n.maxRounds = Number(input.value);
        customChanged();
      };
      rounds.append(input);
      card.append(rounds);
    }
    box.append(card);
  }
  $('add-node').disabled = running || customDraft.nodes.length >= 12;
}
