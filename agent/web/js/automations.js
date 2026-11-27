(function () {
  // ─── State ────────────────────────────────────────────────────────────
  const state = {
    isOpen: false,
    listLoading: false,
    jobs: [],
    currentPage: 1,
    pageSize: 10,
    sortBy: 'starts_at',
    searchQuery: '',
    formOptions: null,
    formOptionsLoading: false,
    currentJobId: null,
    currentJob: null,
    currentJobRuns: [],
    jobLoading: false,
    runsLoading: false,
    saving: false,
    deleting: false,
    executing: false,
    workflowMode: 'visual',
    workflowConfig: null,
    rawJsonText: '',
    rawJsonValid: true,
    drawflowEditor: null,
    connectionMetadata: {},
    nodeCounter: 0,
    cronPreset: 'daily',
    cronCustomDays: [],
    cronCustomDates: [],
    cronCustomTime: '09:00',
    cronDayOfMonth: 1,
    cronMode: 'preset',
    canvasOrientation: 'horizontal',
    isFullscreen: false,
    draftForm: null,
    suppressConnectionEvents: false,
  };

  const elements = {};

  let loadWorkflowToken = 0;
  let loadConnectionsTimer = null;
  let connectionRefreshTimers = [];

  // ─── Priority Mapping ─────────────────────────────────────────────────
  const PRIORITY_MAP = {
    1: 'very low',
    2: 'low',
    3: 'medium',
    4: 'high',
    5: 'very high',
  };

  const PRIORITY_REVERSE = Object.fromEntries(
    Object.entries(PRIORITY_MAP).map(([k, v]) => [v, parseInt(k)])
  );

  const STATUS_COLORS = {
    idle: 'var(--muted)',
    queued: 'var(--accent)',
    running: 'var(--accent)',
    success: '#198754',
    fail: 'var(--danger)',
    error: 'var(--danger)',
    missed: '#f59e0b',
    skipped: 'var(--muted)',
  };

  const STATUS_ICONS = {
    idle: 'bi-clock',
    queued: 'bi-hourglass-split',
    running: 'bi-arrow-repeat spin',
    success: 'bi-check-circle-fill',
    fail: 'bi-x-circle-fill',
    error: 'bi-exclamation-circle-fill',
    missed: 'bi-exclamation-triangle-fill',
    skipped: 'bi-dash-circle',
  };

  const SORT_OPTIONS = [
    { value: 'starts_at', label: 'Next Run ↑' },
    { value: 'starts_at_reverse', label: 'Next Run ↓' },
    { value: 'name', label: 'Name A→Z' },
    { value: 'name_reverse', label: 'Name Z→A' },
    { value: 'priority', label: 'Priority ↑' },
    { value: 'priority_reverse', label: 'Priority ↓' },
    { value: 'status', label: 'Status ↑' },
    { value: 'status_reverse', label: 'Status ↓' },
    { value: 'enabled', label: 'Enabled ↑' },
    { value: 'enabled_reverse', label: 'Enabled ↓' },
  ];

  // ─── Cron Presets ─────────────────────────────────────────────────────
  const CRON_PRESETS = [
    { id: 'every_minute', label: 'Every Minute', expression: '* * * * *' },
    { id: 'hourly', label: 'Every Hour', expression: '0 * * * *' },
    { id: 'daily', label: 'Every Day', expression: '0 9 * * *' },
    { id: 'weekly', label: 'Every Week', expression: '0 9 * * 1' },
    { id: 'monthly', label: 'Every Month', expression: '0 9 1 * *' },
    { id: 'custom', label: 'Custom...', expression: null },
  ];

  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // ─── Init ─────────────────────────────────────────────────────────────
  function init() {
    elements.overlay = document.getElementById('automations-modal');
    elements.content = document.getElementById('automations-content');
    elements.closeBtn = document.getElementById('automations-close');

    if (elements.closeBtn) {
      elements.closeBtn.addEventListener('click', close);
    }

    window.Events.on('server:cron_job_form', handleFormOptions);
    window.Events.on('server:cron_job_list', handleJobList);
    window.Events.on('server:cron_job_to_review', handleJobDetails);
    window.Events.on('server:cron_job_runs', handleJobRuns);
    window.Events.on('server:cron_job_added', handleJobAdded);
    window.Events.on('server:cron_job_updated', handleJobUpdated);
    window.Events.on('server:cron_job_deleted', handleJobDeleted);
    window.Events.on('server:cron_job_error', handleCronError);
  }

  // ─── Open / Close ─────────────────────────────────────────────────────
  function open() {
    state.isOpen = true;
    if (elements.overlay) elements.overlay.classList.remove('d-none');
    resetListState();
    fetchJobList();
  }

  function close() {
    state.isOpen = false;
    if (elements.overlay) elements.overlay.classList.add('d-none');
  }

  function resetListState() {
    state.currentPage = 1;
    state.searchQuery = '';
    state.sortBy = 'starts_at';
  }

  // ─── Backend Requests ─────────────────────────────────────────────────
  function fetchFormOptions() {
    if (state.formOptions) return;
    state.formOptionsLoading = true;
    window.Communication.sendCronJobRequest({ type: 'get_cron_job_form' });
  }

  function fetchJobList() {
    state.listLoading = true;
    renderListView();
    window.Communication.sendCronJobRequest({
      type: 'get_cron_job_list',
      limit: state.pageSize,
      page: state.currentPage,
      sort: state.sortBy,
      search: state.searchQuery,
    });
  }

  function fetchJobDetails(jobId) {
    state.jobLoading = true;
    state.currentJobId = jobId;
    window.Communication.sendCronJobRequest({ type: 'get_cron_job', id: jobId });
  }

  function fetchJobRuns(jobId) {
    state.runsLoading = true;
    window.Communication.sendCronJobRequest({ type: 'get_job_runs', id: jobId, filters: [] });
  }

  function submitAddJob(payload) {
    state.saving = true;
    window.Communication.sendCronJobRequest({ type: 'add_cron_job', ...payload });
  }

  function submitUpdateJob(payload) {
    state.saving = true;
    window.Communication.sendCronJobRequest({ type: 'update_cron_job', ...payload });
  }

  function submitDeleteJob(jobId) {
    state.deleting = true;
    window.Communication.sendCronJobRequest({ type: 'delete_cron_job', id: jobId });
  }

  function submitExecuteJob(jobId) {
    state.executing = true;
    window.Communication.sendCronJobRequest({ type: 'execute_cron_job', id: jobId });
  }

  // ─── Response Handlers ────────────────────────────────────────────────
  function handleFormOptions(data) {
    state.formOptionsLoading = false;
    state.formOptions = data;

    if (state.isOpen && elements.content) {
      if (state.currentJob) renderJobForm(state.currentJob);
      else renderJobForm(null);
    }
  }

  function handleJobList(data) {
    state.listLoading = false;
    state.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    renderListView();
  }

  function handleJobDetails(data) {
    if (data.id !== state.currentJobId) return;

    state.jobLoading = false;
    state.currentJob = data;
    state.workflowConfig = data.workflow_config || null;
    state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
    state.rawJsonValid = true;

    renderJobDetailView();
  }

  function handleJobRuns(data) {
    if (state.currentJobId && data.id && data.id !== state.currentJobId) return;

    state.runsLoading = false;
    state.currentJobRuns = Array.isArray(data.runs) ? data.runs : [];

    const runsContainer = elements.content?.querySelector('.job-runs-list');
    if (runsContainer) renderRunsList(runsContainer);
  }

  function handleJobAdded(data) {
    state.saving = false;
    window.DomUtils.toast('Cron job created successfully.', 'success');
    fetchJobList();
    showListView();
  }

  function handleJobUpdated(data) {
    state.saving = false;
    window.DomUtils.toast('Cron job updated successfully.', 'success');

    if (state.currentJobId) {
      fetchJobDetails(state.currentJobId);
      fetchJobRuns(state.currentJobId);
    }

    fetchJobList();
  }

  function handleJobDeleted(data) {
    state.deleting = false;
    window.DomUtils.toast(`Job "${data.name || data.id}" deleted.`, 'success');

    if (state.currentJobId === data.id) {
      state.currentJobId = null;
      state.currentJob = null;
      state.currentJobRuns = [];
      destroyDrawflow();
    }

    fetchJobList();
    showListView();
  }

  function handleCronError(data) {
    state.saving = false;
    state.deleting = false;
    state.executing = false;
    state.listLoading = false;
    state.jobLoading = false;
    state.runsLoading = false;

    const message = data.message || data.error || 'An error occurred.';
    window.DomUtils.toast(message, 'danger');
    renderCurrentView();
  }

  // ─── Render: List View ────────────────────────────────────────────────
  function showListView() {
    renderListView();
  }

  function renderListView() {
    if (!elements.content) return;
    window.DomUtils.clear(elements.content);

    const controls = window.DomUtils.el('div', { class: 'automations-controls' },
      window.DomUtils.el('div', { class: 'automations-search' },
        window.DomUtils.el('input', {
          type: 'text',
          class: 'form-control form-control-sm',
          placeholder: 'Search jobs...',
          value: state.searchQuery,
          id: 'cron-search-input'
        })
      ),
      window.DomUtils.el('div', { class: 'automations-sort' },
        window.DomUtils.el('select', { class: 'form-select form-select-sm', id: 'cron-sort-select' },
          ...SORT_OPTIONS.map(opt =>
            window.DomUtils.el('option', {
              value: opt.value,
              selected: opt.value === state.sortBy ? 'selected' : undefined
            }, opt.label)
          )
        )
      ),
      window.DomUtils.el('button', {
        class: 'btn btn-sm btn-primary',
        id: 'cron-add-btn',
        type: 'button'
      },
        window.DomUtils.el('i', { class: 'bi bi-plus-lg me-1' }),
        'New Job'
      )
    );

    elements.content.append(controls);

    const searchInput = document.getElementById('cron-search-input');
    let searchTimeout = null;

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(() => {
          state.searchQuery = searchInput.value.trim();
          state.currentPage = 1;
          fetchJobList();
        }, 400);
      });
    }

    const sortSelect = document.getElementById('cron-sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        state.sortBy = sortSelect.value;
        state.currentPage = 1;
        fetchJobList();
      });
    }

    const addBtn = document.getElementById('cron-add-btn');
    if (addBtn) addBtn.addEventListener('click', () => openCreateForm());

    if (state.listLoading) {
      elements.content.append(
        window.DomUtils.el('div', { class: 'automations-loading' },
          window.DomUtils.el('i', { class: 'bi bi-arrow-repeat spin' }),
          ' Loading jobs...'
        )
      );
      return;
    }

    if (!state.jobs.length) {
      elements.content.append(
        window.DomUtils.el('div', { class: 'automations-empty' },
          window.DomUtils.el('i', { class: 'bi bi-inbox' }),
          window.DomUtils.el('p', {},
            state.searchQuery ? 'No jobs match your search.' : 'No cron jobs yet.'
          )
        )
      );
      return;
    }

    const listContainer = window.DomUtils.el('div', { class: 'cron-jobs-list' });
    state.jobs.forEach(job => listContainer.append(createJobCard(job)));
    elements.content.append(listContainer);

    const pagination = window.DomUtils.el('div', { class: 'automations-pagination' },
      window.DomUtils.el('button', {
        class: 'btn btn-sm btn-outline-secondary',
        disabled: state.currentPage <= 1 ? 'disabled' : undefined,
        id: 'cron-prev-page',
        type: 'button'
      }, '← Prev'),
      window.DomUtils.el('span', { class: 'automations-page-info' }, `Page ${state.currentPage}`),
      window.DomUtils.el('button', {
        class: 'btn btn-sm btn-outline-secondary',
        disabled: state.jobs.length < state.pageSize ? 'disabled' : undefined,
        id: 'cron-next-page',
        type: 'button'
      }, 'Next →')
    );

    elements.content.append(pagination);

    const prevBtn = document.getElementById('cron-prev-page');
    const nextBtn = document.getElementById('cron-next-page');

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (state.currentPage > 1) {
          state.currentPage--;
          fetchJobList();
        }
      });
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        if (state.jobs.length >= state.pageSize) {
          state.currentPage++;
          fetchJobList();
        }
      });
    }
  }

  function createJobCard(job) {
    const statusColor = STATUS_COLORS[job.status] || 'var(--muted)';
    const statusIcon = STATUS_ICONS[job.status] || 'bi-question-circle';
    const priorityLabel = PRIORITY_MAP[job.priority] || `Priority ${job.priority}`;

    const card = window.DomUtils.el('div', { class: 'cron-job-card', 'data-job-id': job.id },
      window.DomUtils.el('div', { class: 'cron-job-card-header' },
        window.DomUtils.el('div', { class: 'cron-job-card-title' },
          window.DomUtils.el('span', {
            class: 'cron-status-dot',
            style: `background-color: ${statusColor}`
          }),
          window.DomUtils.el('span', { class: 'cron-job-name' }, job.name || 'Untitled'),
          job.enabled
            ? window.DomUtils.el('span', { class: 'badge text-bg-success cron-enabled-badge' }, 'Enabled')
            : window.DomUtils.el('span', { class: 'badge text-bg-secondary cron-enabled-badge' }, 'Disabled')
        ),
        window.DomUtils.el('div', { class: 'cron-job-card-actions' },
          window.DomUtils.iconButton('bi-eye', 'View', () => openJobDetails(job.id)),
          window.DomUtils.iconButton('bi-play-fill', 'Execute Now', () => confirmExecute(job.id)),
          window.DomUtils.iconButton('bi-trash', 'Delete', () => confirmDelete(job.id), 'danger')
        )
      ),
      window.DomUtils.el('div', { class: 'cron-job-card-meta' },
        window.DomUtils.el('span', { class: 'cron-meta-item' },
          window.DomUtils.el('i', { class: `bi ${statusIcon}` }),
          ` ${job.status || 'unknown'}`
        ),
        window.DomUtils.el('span', { class: 'cron-meta-item' },
          window.DomUtils.el('i', { class: 'bi bi-flag' }),
          ` ${priorityLabel}`
        ),
        job.starts_at
          ? window.DomUtils.el('span', { class: 'cron-meta-item' },
              window.DomUtils.el('i', { class: 'bi bi-clock' }),
              ` ${formatTimestamp(job.starts_at)}`
            )
          : null
      )
    );

    card.addEventListener('click', (e) => {
      if (!e.target.closest('.cron-job-card-actions')) {
        openJobDetails(job.id);
      }
    });

    return card;
  }

  // ─── Render: Job Details ──────────────────────────────────────────────
  function openJobDetails(jobId) {
    destroyDrawflow();

    state.currentJobId = jobId;
    state.currentJob = null;
    state.currentJobRuns = [];
    state.workflowMode = 'visual';

    fetchJobDetails(jobId);
    fetchJobRuns(jobId);
    fetchFormOptions();

    renderJobDetailView();
  }

  function renderJobDetailView() {
    if (!elements.content) return;
    window.DomUtils.clear(elements.content);

    const backBtn = window.DomUtils.el('button', {
      class: 'btn btn-sm btn-outline-secondary mb-3',
      type: 'button'
    },
      window.DomUtils.el('i', { class: 'bi bi-arrow-left me-1' }),
      'Back to List'
    );

    backBtn.addEventListener('click', () => {
      destroyDrawflow();
      state.currentJobId = null;
      fetchJobList();
      showListView();
    });

    elements.content.append(backBtn);

    if (state.jobLoading && !state.currentJob) {
      elements.content.append(
        window.DomUtils.el('div', { class: 'automations-loading' },
          window.DomUtils.el('i', { class: 'bi bi-arrow-repeat spin' }),
          ' Loading job details...'
        )
      );
      return;
    }

    if (!state.currentJob) return;

    const job = state.currentJob;

    const header = window.DomUtils.el('div', { class: 'job-detail-header' },
      window.DomUtils.el('h3', {}, job.name || 'Untitled Job'),
      window.DomUtils.el('div', { class: 'job-detail-actions' },
        window.DomUtils.el('button', {
          class: 'btn btn-sm btn-primary',
          id: 'job-edit-btn',
          type: 'button'
        },
          window.DomUtils.el('i', { class: 'bi bi-pencil me-1' }),
          'Edit'
        ),
        window.DomUtils.el('button', {
          class: 'btn btn-sm btn-success',
          id: 'job-execute-btn',
          type: 'button'
        },
          window.DomUtils.el('i', { class: 'bi bi-play-fill me-1' }),
          'Execute Now'
        ),
        window.DomUtils.el('button', {
          class: 'btn btn-sm btn-outline-danger',
          id: 'job-delete-btn',
          type: 'button'
        },
          window.DomUtils.el('i', { class: 'bi bi-trash me-1' }),
          'Delete'
        )
      )
    );

    elements.content.append(header);

    const info = window.DomUtils.el('div', { class: 'job-detail-info' },
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Description:'),
        window.DomUtils.el('span', {}, job.description || '—')
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Status:'),
        window.DomUtils.el('span', {
          style: `color: ${STATUS_COLORS[job.status] || 'inherit'}`
        }, job.status || 'unknown')
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Enabled:'),
        window.DomUtils.el('span', {}, job.enabled ? 'Yes' : 'No')
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Priority:'),
        window.DomUtils.el('span', {}, PRIORITY_MAP[job.priority] || String(job.priority))
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Cron Expression:'),
        window.DomUtils.el('code', {}, job.repeatation_expression || '—')
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Misfire Policy:'),
        window.DomUtils.el('span', {}, job.misfire_policy || '—')
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Window:'),
        window.DomUtils.el('span', {}, `${job.window_minutes ?? '—'} minutes`)
      ),
      window.DomUtils.el('div', { class: 'job-info-row' },
        window.DomUtils.el('span', { class: 'job-info-label' }, 'Max Runs:'),
        window.DomUtils.el('span', {}, String(job.max_runs ?? '—'))
      )
    );

    elements.content.append(info);

    const workflowSection = window.DomUtils.el('div', { class: 'job-workflow-section' },
      window.DomUtils.el('h4', {}, 'Workflow'),
      window.DomUtils.el('div', { class: 'workflow-mode-toggle' },
        window.DomUtils.el('button', {
          class: `btn btn-sm ${state.workflowMode === 'visual' ? 'btn-primary' : 'btn-outline-secondary'}`,
          id: 'workflow-visual-btn',
          type: 'button'
        }, 'Visual'),
        window.DomUtils.el('button', {
          class: `btn btn-sm ${state.workflowMode === 'json' ? 'btn-primary' : 'btn-outline-secondary'}`,
          id: 'workflow-json-btn',
          type: 'button'
        }, 'Raw JSON')
      ),
      window.DomUtils.el('div', { class: 'workflow-editor-container', id: 'workflow-editor' })
    );

    elements.content.append(workflowSection);

    const visualBtn = document.getElementById('workflow-visual-btn');
    const jsonBtn = document.getElementById('workflow-json-btn');

    if (visualBtn) visualBtn.addEventListener('click', () => switchWorkflowMode('visual'));
    if (jsonBtn) jsonBtn.addEventListener('click', () => switchWorkflowMode('json'));

    renderWorkflowEditor();

    const runsSection = window.DomUtils.el('div', { class: 'job-runs-section' },
      window.DomUtils.el('h4', {}, 'Execution History'),
      window.DomUtils.el('div', { class: 'job-runs-list' })
    );

    elements.content.append(runsSection);
    renderRunsList(runsSection.querySelector('.job-runs-list'));

    const editBtn = document.getElementById('job-edit-btn');
    const executeBtn = document.getElementById('job-execute-btn');
    const deleteBtn = document.getElementById('job-delete-btn');

    if (editBtn) editBtn.addEventListener('click', () => openEditForm(job));
    if (executeBtn) executeBtn.addEventListener('click', () => confirmExecute(job.id));
    if (deleteBtn) deleteBtn.addEventListener('click', () => confirmDelete(job.id));
  }

  // ─── Workflow Editor ──────────────────────────────────────────────────
  function switchWorkflowMode(mode) {
    if (mode === state.workflowMode) return;

    if (state.workflowMode === 'json' && mode === 'visual') {
      try {
        const parsed = JSON.parse(state.rawJsonText);
        state.workflowConfig = parsed;
      } catch (e) {
        window.DomUtils.toast('Cannot switch to Visual: JSON is invalid.', 'danger');
        return;
      }
    } else if (state.workflowMode === 'visual' && mode === 'json') {
      state.workflowConfig = serializeWorkflowFromGraph();
      state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
    }

    state.workflowMode = mode;
    renderJobDetailView();
  }

  function renderWorkflowEditor() {
    const container = document.getElementById('workflow-editor');
    if (!container) return;

    window.DomUtils.clear(container);

    if (state.workflowMode === 'visual') renderDrawflowEditor(container);
    else renderJsonEditor(container);
  }

  function renderDrawflowEditor(container) {
    window.DomUtils.clear(container);

    const exitBtn = window.DomUtils.el('button', {
      class: 'btn btn-sm btn-outline-danger workflow-exit-fullscreen-btn',
      type: 'button'
    },
      window.DomUtils.el('i', { class: 'bi bi-x-lg me-1' }),
      'Exit Fullscreen'
    );

    exitBtn.addEventListener('click', () => {
      container.classList.remove('fullscreen');
      const externalBtn = document.getElementById('workflow-fullscreen-btn');
      if (externalBtn) {
        externalBtn.innerHTML = '<i class="bi bi-arrows-fullscreen"></i>';
      }
    });

    container.append(exitBtn);

    const wrapper = window.DomUtils.el('div', {
      class: `drawflow-wrapper ${state.canvasOrientation === 'vertical' ? 'vertical' : ''}`
    });

    const palette = window.DomUtils.el('div', { class: 'drawflow-palette' });
    palette.append(window.DomUtils.el('h5', { class: 'palette-title' }, 'Tools'));

    const tools = state.formOptions?.tools || [];

    if (tools.length === 0 && !state.formOptions) {
      palette.append(window.DomUtils.el('div', { class: 'text-muted small' }, 'Loading tools...'));
    } else {
      tools.forEach(tool => {
        const toolCard = window.DomUtils.el('div', { class: 'palette-tool-card', draggable: 'True' },
          window.DomUtils.el('div', { class: 'palette-tool-name' }, tool.name),
          window.DomUtils.el('div', { class: 'palette-tool-desc' }, tool.description || '')
        );

        toolCard.addEventListener('click', () => addToolToCanvas(tool));

        toolCard.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('application/json', JSON.stringify(tool));
          toolCard.classList.add('dragging');
        });

        toolCard.addEventListener('dragend', () => toolCard.classList.remove('dragging'));

        palette.append(toolCard);
      });
    }

    const canvasId = 'drawflow-canvas-' + Date.now();
    const drawflowDiv = window.DomUtils.el('div', { id: canvasId, class: 'drawflow-canvas' });

    wrapper.append(palette, drawflowDiv);
    container.append(wrapper);

    if (state.drawflowEditor) destroyDrawflow();

    try {
      const rect = drawflowDiv.getBoundingClientRect();
      if (rect.height === 0) {
        drawflowDiv.style.height = '500px';
      }

      state.drawflowEditor = new Drawflow(drawflowDiv);
      state.drawflowEditor.start();
      state.drawflowEditor.reroute = true;

      drawflowDiv.style.touchAction = 'manipulation';

      state.drawflowEditor.on('connectionCreated', () => {
        if (state.suppressConnectionEvents) return;

        setTimeout(() => {
          renderConnectionsList();
          scheduleConnectionRefresh();
        }, 100);
      });

      state.drawflowEditor.on('connectionRemoved', () => {
        if (state.suppressConnectionEvents) return;

        setTimeout(() => {
          renderConnectionsList();
        }, 50);
      });

      drawflowDiv.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      });

      drawflowDiv.addEventListener('drop', (e) => {
        e.preventDefault();

        try {
          const toolData = JSON.parse(e.dataTransfer.getData('application/json'));
          const dropRect = drawflowDiv.getBoundingClientRect();
          addToolToCanvas(toolData, e.clientX - dropRect.left, e.clientY - dropRect.top);
        } catch (err) {}
      });

      drawflowDiv.addEventListener('input', handleNodeInputChange);
      drawflowDiv.addEventListener('change', handleNodeInputChange);

      drawflowDiv.addEventListener('mousedown', (e) => {
        if (
          e.target.closest('.node-input') ||
          e.target.closest('.node-condition-input')
        ) {
          e.stopPropagation();
        }
      }, true);

      drawflowDiv.addEventListener('click', (e) => {
        const collapseBtn = e.target.closest('.node-collapse-btn');
        if (!collapseBtn) return;

        e.stopPropagation();

        const nodeEl = collapseBtn.closest('.drawflow-node');
        if (!nodeEl) return;

        nodeEl.classList.toggle('collapsed');

        const icon = collapseBtn.querySelector('i');
        if (icon) {
          icon.className = nodeEl.classList.contains('collapsed')
            ? 'bi bi-chevron-down'
            : 'bi bi-chevron-up';
        }

        scheduleConnectionRefresh();
      });

      if (state.workflowConfig) loadWorkflowIntoDrawflow(state.workflowConfig);
    } catch (e) {
      console.error('Failed to initialize Drawflow:', e);
    }
  }

  // ─── Drawflow Helpers ─────────────────────────────────────────────────
  function getDrawflowHomeData() {
    const editor = state.drawflowEditor;
    if (!editor) return {};

    return (
      editor.drawflow?.drawflow?.Home?.data ||
      editor.drawflow?.Home?.data ||
      {}
    );
  }

  function getDrawflowNodeElement(id) {
    const raw = String(id);

    return (
      document.getElementById(`node_${raw}`) ||
      document.getElementById(`node-${raw}`) ||
      document.querySelector(
        `.drawflow-node[id="node_${raw}"], .drawflow-node[id="node-${raw}"]`
      )
    );
  }

  function clearDrawflowNodes() {
    const editor = state.drawflowEditor;
    if (!editor) return;

    const previousSuppressValue = state.suppressConnectionEvents;
    state.suppressConnectionEvents = true;

    try {
      const data = getDrawflowHomeData();

      Object.keys(data).forEach(id => {
        try {
          editor.removeNodeId(id);
        } catch (e) {}
      });
    } finally {
      state.suppressConnectionEvents = previousSuppressValue;
    }
  }

  function convertInputValue(rawValue, fieldType) {
    const value = String(rawValue ?? '');

    if (fieldType === 'boolean') {
      return value === 'True';
    }

    if (fieldType === 'array') {
      return value
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
    }

    if (fieldType === 'number') {
      if (value.trim() === '') return '';
      const num = Number(value);
      return Number.isNaN(num) ? value : num;
    }

    if (fieldType === 'object' || fieldType === 'json') {
      try {
        return JSON.parse(value);
      } catch (e) {
        return value;
      }
    }

    return value;
  }

  function getNodeLabel(id) {
    try {
      const node = state.drawflowEditor.getNodeFromId(id);
      const name = node?.data?.tool || 'node';
      const customId = node?.data?.nodeId ?? id;

      return `${name} #${customId}`;
    } catch (e) {
      return `node #${id}`;
    }
  }

  function handleNodeInputChange(event) {
    const conditionEl = event.target.closest('.node-condition-input');

    if (conditionEl) {
      const nodeEl = conditionEl.closest('.drawflow-node');
      if (!nodeEl) return;

      const nodeId = String(nodeEl.id).replace(/^node[-_]/, '');
      const homeData = getDrawflowHomeData();
      const node = homeData[nodeId];

      if (!node || !node.data) return;

      node.data.condition = conditionEl.value || 'True';
      return;
    }

    const inputEl = event.target.closest('.node-input');
    if (!inputEl) return;

    const group = inputEl.closest('.node-input-group');
    const nodeEl = inputEl.closest('.drawflow-node');

    if (!group || !nodeEl) return;

    const fieldName = inputEl.dataset.field || group.dataset.field;
    if (!fieldName) return;

    const nodeId = String(nodeEl.id).replace(/^node[-_]/, '');
    const homeData = getDrawflowHomeData();
    const node = homeData[nodeId];

    if (!node || !node.data) return;

    const schema = Array.isArray(node.data.schema) ? node.data.schema : [];
    const fieldMeta = schema.find(field => field.name === fieldName);
    const fieldType = fieldMeta?.type || 'string';

    if (!node.data.inputs || typeof node.data.inputs !== 'object') {
      node.data.inputs = {};
    }

    node.data.inputs[fieldName] = convertInputValue(inputEl.value, fieldType);
  }

  function getActiveConnectionsFromOutputs() {
    const connections = [];
    const data = getDrawflowHomeData();

    Object.entries(data).forEach(([outputId, node]) => {
      if (!node || !node.outputs) return;

      Object.entries(node.outputs).forEach(([outputClass, outputData]) => {
        const list = outputData?.connections;
        if (!Array.isArray(list)) return;

        list.forEach(conn => {
          connections.push({
            output_id: String(outputId),
            input_id: String(conn.node ?? conn.input_id ?? ''),
            output_class: outputClass,
            input_class: conn.input || conn.input_class || 'input_1'
          });
        });
      });
    });

    return connections;
  }

  function refreshAllConnections() {
    const editor = state.drawflowEditor;
    if (!editor || typeof editor.updateConnectionNodes !== 'function') return;

    const data = getDrawflowHomeData();

    Object.keys(data).forEach(id => {
      try {
        editor.updateConnectionNodes(id);
      } catch (e) {}

      try {
        editor.updateConnectionNodes(Number(id));
      } catch (e) {}
    });
  }

  function forceRedrawConnections() {
    const editor = state.drawflowEditor;
    if (!editor) return;

    const connections = getActiveConnectionsFromOutputs();
    if (!connections.length) return;

    state.suppressConnectionEvents = true;

    try {
      connections.forEach(conn => {
        try {
          editor.removeSingleConnection(
            conn.output_id,
            conn.input_id,
            conn.output_class,
            conn.input_class
          );
        } catch (e) {}
      });

      connections.forEach(conn => {
        try {
          editor.addConnection(
            conn.output_id,
            conn.input_id,
            conn.output_class,
            conn.input_class
          );
        } catch (e) {}
      });
    } finally {
      state.suppressConnectionEvents = false;
    }

    requestAnimationFrame(() => {
      refreshAllConnections();
    });
  }

  function scheduleConnectionRefresh() {
    connectionRefreshTimers.forEach(timer => clearTimeout(timer));
    connectionRefreshTimers = [];

    connectionRefreshTimers.push(setTimeout(() => {
      requestAnimationFrame(() => {
        refreshAllConnections();
        forceRedrawConnections();
      });
    }, 10));
  }

  function estimateNodeHeight(schema) {
    const inputCount = Array.isArray(schema) ? schema.length : 0;

    // header + padding + approximate height of each input row
    return 80 + inputCount * 54;
  }

  function applyAutoLayout(overrideLinks = null) {
    const editor = state.drawflowEditor;
    if (!editor) return;

    const workflow = serializeWorkflowFromGraph();

    const links = Array.isArray(overrideLinks)
      ? overrideLinks
      : (workflow.links || []);

    const data = getDrawflowHomeData();

    const heights = {};

    Object.entries(data).forEach(([drawflowId, node]) => {
      const customId = String(node?.data?.nodeId ?? drawflowId);
      const nodeEl = getDrawflowNodeElement(drawflowId);

      heights[customId] = nodeEl?.offsetHeight || 150;
    });

    const positions = calculateNodePositions(
      workflow.steps || [],
      links,
      state.canvasOrientation,
      heights
    );

    Object.entries(data).forEach(([drawflowId, node]) => {
      const customId = String(node?.data?.nodeId ?? drawflowId);
      const pos = positions[customId];

      if (!pos) return;

      node.pos_x = pos.x;
      node.pos_y = pos.y;

      const nodeEl = getDrawflowNodeElement(drawflowId);

      if (nodeEl) {
        nodeEl.style.left = `${pos.x}px`;
        nodeEl.style.top = `${pos.y}px`;
      }
    });

    scheduleConnectionRefresh();
  }

  function escapeAttr(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderNodeConditionHTML(condition) {
    const safeCondition = escapeAttr(condition ?? 'True');

    return `
      <div class="node-condition-group">
        <label>Condition</label>
        <input
          type="text"
          class="node-condition-input"
          value="${safeCondition}"
          placeholder="True"
        />
      </div>
    `;
  }

  function calculateNodePositions(steps, links, orientation, nodeHeights = {}) {
    const nodeIds = steps.map(step => String(step.id));

    if (nodeIds.length === 0) return {};

    const stepById = {};

    steps.forEach(step => {
      stepById[String(step.id)] = step;
    });

    // Build incoming dependency map
    const incomingDeps = {};

    nodeIds.forEach(id => {
      incomingDeps[id] = [];
    });

    (links || []).forEach(link => {
      const from = String(link.from ?? link.source_node);
      const to = String(link.to ?? link.target_node);

      if (incomingDeps[to] !== undefined) {
        incomingDeps[to].push(from);
      }
    });

    // Calculate dependency stage for each node
    const stages = {};

    function getStage(nodeId, visited = new Set()) {
      if (stages[nodeId] !== undefined) return stages[nodeId];
      if (visited.has(nodeId)) return 0;

      visited.add(nodeId);

      const deps = incomingDeps[nodeId] || [];

      if (deps.length === 0) {
        stages[nodeId] = 0;
      } else {
        let maxDepStage = 0;

        deps.forEach(depId => {
          const depStage = getStage(depId, visited);
          if (depStage > maxDepStage) maxDepStage = depStage;
        });

        stages[nodeId] = maxDepStage + 1;
      }

      return stages[nodeId];
    }

    nodeIds.forEach(id => getStage(id));

    // Group nodes by stage
    const stageGroups = {};

    nodeIds.forEach(id => {
      const stage = stages[id];

      if (!stageGroups[stage]) stageGroups[stage] = [];
      stageGroups[stage].push(id);
    });

    const stageKeys = Object.keys(stageGroups)
      .map(Number)
      .sort((a, b) => a - b);

    const canvas = document.querySelector('.drawflow-canvas');
    const canvasWidth = canvas?.clientWidth || 900;
    const canvasHeight = canvas?.clientHeight || 500;

    const positions = {};

    const MARGIN = 40;
    const DEFAULT_NODE_HEIGHT = 120;
    const INPUT_ROW_HEIGHT = 56;
    const NODE_WIDTH_APPROX = 220;

    function getNodeHeight(id) {
      const explicit = Number(nodeHeights[id]);

      if (Number.isFinite(explicit) && explicit > 0) {
        return explicit;
      }

      const step = stepById[id];
      const inputCount = step?.inputs ? Object.keys(step.inputs).length : 0;

      return DEFAULT_NODE_HEIGHT + inputCount * INPUT_ROW_HEIGHT;
    }

    // ─── Vertical layout: top → bottom ─────────────────────────────────
    if (orientation === 'vertical') {
      const VERTICAL_STAGE_GAP = 140;
      const VERTICAL_NODE_SPACING = 270;

      let currentY = MARGIN;

      stageKeys.forEach(stage => {
        const nodesInStage = stageGroups[stage];

        const maxHeight = Math.max(
          ...nodesInStage.map(id => getNodeHeight(id))
        );

        const totalWidth =
          (nodesInStage.length - 1) * VERTICAL_NODE_SPACING + NODE_WIDTH_APPROX;

        const startX = totalWidth <= canvasWidth
          ? (canvasWidth - totalWidth) / 2
          : MARGIN;

        nodesInStage.forEach((id, index) => {
          positions[id] = {
            x: Math.max(MARGIN, startX + index * VERTICAL_NODE_SPACING),
            y: currentY
          };
        });

        currentY += maxHeight + VERTICAL_STAGE_GAP;
      });

      return positions;
    }

    // ─── Horizontal layout: left → right ───────────────────────────────
    const HORIZONTAL_STAGE_SPACING = 340;
    const HORIZONTAL_NODE_GAP = 70;

    const totalGraphWidth =
      (stageKeys.length - 1) * HORIZONTAL_STAGE_SPACING + NODE_WIDTH_APPROX;

    const baseX = totalGraphWidth <= canvasWidth
      ? Math.max(MARGIN, (canvasWidth - totalGraphWidth) / 2)
      : MARGIN;

    stageKeys.forEach(stage => {
      const nodesInStage = stageGroups[stage];

      const heights = nodesInStage.map(id => getNodeHeight(id));

      const totalColumnHeight =
        heights.reduce((sum, h) => sum + h, 0) +
        Math.max(0, nodesInStage.length - 1) * HORIZONTAL_NODE_GAP;

      // Center vertically only if the whole column fits inside the canvas.
      // Otherwise start from the top margin to prevent overlapping caused by clamping.
      let currentY = totalColumnHeight <= canvasHeight - MARGIN * 2
        ? (canvasHeight - totalColumnHeight) / 2
        : MARGIN;

      const x = baseX + stage * HORIZONTAL_STAGE_SPACING;

      nodesInStage.forEach((id, index) => {
        positions[id] = {
          x: Math.max(MARGIN, x),
          y: Math.max(MARGIN, currentY)
        };

        currentY += heights[index] + HORIZONTAL_NODE_GAP;
      });
    });

    return positions;
  }

  function applyAutoLayout() {
    const editor = state.drawflowEditor;
    if (!editor) return;

    const workflow = serializeWorkflowFromGraph();

    const positions = calculateNodePositions(
      workflow.steps || [],
      workflow.links || [],
      state.canvasOrientation
    );

    const data = getDrawflowHomeData();

    Object.entries(data).forEach(([drawflowId, node]) => {
      const customId = String(node?.data?.nodeId ?? drawflowId);
      const pos = positions[customId];

      if (!pos) return;

      node.pos_x = pos.x;
      node.pos_y = pos.y;

      const nodeEl = getDrawflowNodeElement(drawflowId);
      if (nodeEl) {
        nodeEl.style.left = `${pos.x}px`;
        nodeEl.style.top = `${pos.y}px`;
      }
    });

    setTimeout(() => {
      forceRedrawConnections();
    }, 10);
  }

  // ─── Connections List ─────────────────────────────────────────────────
  function renderConnectionsList() {
    const listEl = document.getElementById('workflow-connections-list');
    if (!listEl) return;

    window.DomUtils.clear(listEl);

    if (!state.drawflowEditor) {
      listEl.append(
        window.DomUtils.el('div', { class: 'text-muted small' },
          'No workflow editor active.'
        )
      );
      return;
    }

    const connections = [];

    try {
      const homeData = getDrawflowHomeData();

      Object.entries(homeData).forEach(([outputId, node]) => {
        if (!node || !node.outputs) return;

        Object.entries(node.outputs).forEach(([outputClass, outputData]) => {
          const list = outputData?.connections;
          if (!Array.isArray(list)) return;

          list.forEach(conn => {
            connections.push({
              output_id: outputId,
              input_id: String(conn.node ?? conn.input_id ?? '')
            });
          });
        });
      });
    } catch (e) {
      console.warn('Failed to read connections from Drawflow:', e);
    }

    if (connections.length === 0) {
      listEl.append(
        window.DomUtils.el('div', { class: 'text-muted small' },
          'No connections yet. Draw a line between nodes to create one.'
        )
      );
      return;
    }

    connections.forEach(conn => {
      const row = window.DomUtils.el('div', { class: 'connection-row' },
        window.DomUtils.el('span', { class: 'connection-label' },
          `${getNodeLabel(conn.output_id)} → ${getNodeLabel(conn.input_id)}`
        ),
        window.DomUtils.el('span', { class: 'text-muted small' }, 'linked')
      );

      listEl.append(row);
    });
  }

  function showConnectionConditionTooltip(outputId, inputId) {
    const key = `${outputId}-${inputId}`;
    const meta = state.connectionMetadata[key] || { condition: 'True' };

    const canvas = document.querySelector('.drawflow-canvas');
    if (!canvas) return;

    canvas.querySelectorAll('.connection-condition-tooltip').forEach(el => el.remove());

    const tooltip = window.DomUtils.el('div', { class: 'connection-condition-tooltip' },
      window.DomUtils.el('label', {}, 'Condition (default: true)'),
      window.DomUtils.el('input', {
        type: 'text',
        value: meta.condition || 'True',
        placeholder: 'True'
      })
    );

    tooltip.style.top = '50%';
    tooltip.style.left = '50%';
    tooltip.style.transform = 'translate(-50%, -50%)';

    const input = tooltip.querySelector('input');

    input.addEventListener('change', () => {
      state.connectionMetadata[key] = { condition: input.value || 'True' };
    });

    setTimeout(() => tooltip.remove(), 5000);

    canvas.append(tooltip);
  }

  // ─── Node Management ──────────────────────────────────────────────────
  function addToolToCanvas(tool, posX, posY) {
    if (!state.drawflowEditor) return;

    state.nodeCounter = (state.nodeCounter || 0) + 1;
    const nodeId = state.nodeCounter;

    const inputs = {};
    const inputsHTML = [];

    (tool.input_schema || []).forEach((field) => {
      const fieldName = field.name;
      const fieldType = field.type || 'string';

      let defaultValue = field.default !== undefined ? field.default : '';

      if (fieldType === 'array') {
        defaultValue = Array.isArray(defaultValue) ? defaultValue.join(', ') : '';
      } else if (fieldType === 'boolean') {
        defaultValue = Boolean(defaultValue);
      }

      inputs[fieldName] = defaultValue;

      const displayVal = Array.isArray(defaultValue)
        ? defaultValue.join(', ')
        : (typeof defaultValue === 'object' && defaultValue !== null)
          ? JSON.stringify(defaultValue)
          : String(defaultValue ?? '');

      const safeDisplayVal = String(displayVal).replace(/"/g, '&quot;');

      inputsHTML.push(`<div class="node-input-group">
        <label>${fieldName}</label>
        ${fieldType === 'boolean'
          ? `<select class="node-input" data-field="${fieldName}"><option value="True" ${defaultValue ? 'selected' : ''}>True</option><option value="false" ${!defaultValue ? 'selected' : ''}>False</option></select>`
          : `<input type="text" class="node-input" data-field="${fieldName}" value="${safeDisplayVal}" />`
        }
      </div>`);
    });

     const nodeHTML = `
      <div class="node-header">
        <span class="node-title">${tool.name}<span class="node-id-badge">#${nodeId}</span></span>
        <button class="node-collapse-btn" title="Collapse"><i class="bi bi-chevron-up"></i></button>
      </div>
      ${renderNodeConditionHTML('True')}
      <div class="node-inputs-container">${inputsHTML.join('')}</div>`;

    const canvas = document.querySelector('.drawflow-canvas');

    const x = posX !== undefined ? posX : (canvas ? (canvas.clientWidth / 2) - 100 : 200);
    const y = posY !== undefined ? posY : (canvas ? (canvas.clientHeight / 2) - 50 : 200);

    const editorNodeId = state.drawflowEditor.addNode(
      tool.name,
      1,
      1,
      x,
      y,
      tool.name,
      {
        tool: tool.name,
        nodeId: nodeId,
        condition: 'True',
        inputs: inputs,
        schema: tool.input_schema
      },
      nodeHTML
    );

    requestAnimationFrame(() => {
      if (state.drawflowEditor) {
        state.drawflowEditor.updateConnectionNodes(editorNodeId);
      }
    });
  }

  function loadWorkflowIntoDrawflow(config) {
    if (!state.drawflowEditor || !config) return;

    try {
      const rawSteps = config.steps || config.nodes || config.workflow || [];

      if (!Array.isArray(rawSteps)) return;

      let autoId = 0;

      const steps = rawSteps.map(step => {
        autoId += 1;

        return {
          ...step,
          id: step.id ?? autoId
        };
      });

      const links = Array.isArray(config.links) ? config.links : [];

      state.nodeCounter = 0;

      const positions = calculateNodePositions(
        steps,
        links,
        state.canvasOrientation
      );

      const customToDrawflowId = {};

      steps.forEach(step => {
        const toolName = step.tool || step.name;
        if (!toolName) return;

        const nodeId = step.id;
        const numericNodeId = Number(nodeId);

        if (!Number.isNaN(numericNodeId)) {
          state.nodeCounter = Math.max(state.nodeCounter, numericNodeId);
        } else {
          state.nodeCounter += 1;
        }

        const toolMeta = (state.formOptions?.tools || []).find(t => t.name === toolName);
        const schema = toolMeta?.input_schema || [];
        const inputs = step.inputs || step.parameters || {};
        const condition = step.condition ?? 'True';

        const inputsHTML = [];

        schema.forEach(field => {
          const rawInput = inputs[field.name];

          let val;

          if (
            rawInput &&
            typeof rawInput === 'object' &&
            !Array.isArray(rawInput) &&
            'value' in rawInput
          ) {
            val = rawInput.value;
          } else if (rawInput !== undefined) {
            val = rawInput;
          } else {
            val = field.default !== undefined ? field.default : '';
          }

          if (field.type === 'boolean' && typeof val === 'string') {
            val = val === 'True';
          }

          const displayVal = Array.isArray(val)
            ? val.join(', ')
            : (typeof val === 'object' && val !== null)
              ? JSON.stringify(val)
              : String(val ?? '');

          const safeDisplayVal = escapeAttr(displayVal);

          inputsHTML.push(`<div class="node-input-group">
            <label>${field.name}</label>
            ${field.type === 'boolean'
              ? `<select class="node-input" data-field="${field.name}"><option value="True" ${val ? 'selected' : ''}>True</option><option value="false" ${!val ? 'selected' : ''}>False</option></select>`
              : `<input type="text" class="node-input" data-field="${field.name}" value="${safeDisplayVal}" />`
            }
          </div>`);
        });

        const nodeHTML = `
          <div class="node-header">
            <span class="node-title">${toolName}<span class="node-id-badge">#${nodeId}</span></span>
            <button class="node-collapse-btn" title="Collapse"><i class="bi bi-chevron-up"></i></button>
          </div>
          ${renderNodeConditionHTML(condition)}
          <div class="node-inputs-container">${inputsHTML.join('')}</div>`;

        const pos = positions[nodeId] || { x: 150, y: 150 };

        let drawflowId = state.drawflowEditor.addNode(
          toolName,
          1,
          1,
          pos.x,
          pos.y,
          toolName,
          {
            tool: toolName,
            nodeId: nodeId,
            condition: condition,
            inputs: inputs,
            schema: schema
          },
          nodeHTML
        );

        if (drawflowId === undefined || drawflowId === null) {
          const data = getDrawflowHomeData();

          drawflowId = Object.keys(data)
            .map(Number)
            .sort((a, b) => a - b)
            .pop();
        }

        customToDrawflowId[String(nodeId)] = String(drawflowId);
      });

      setTimeout(() => {
        if (!state.drawflowEditor) return;

        links.forEach(link => {
          const fromCustom = String(link.from ?? link.source_node);
          const toCustom = String(link.to ?? link.target_node);

          const outId = customToDrawflowId[fromCustom];
          const inId = customToDrawflowId[toCustom];

          if (!outId || !inId) return;

          try {
            state.drawflowEditor.addConnection(
              outId,
              inId,
              'output_1',
              'input_1'
            );
          } catch (e) {
            console.warn('Failed to add connection:', fromCustom, '->', toCustom, e);
          }
        });

        renderConnectionsList();
        scheduleConnectionRefresh();

      }, 200);

    } catch (e) {
      console.error('Failed to load workflow:', e);
    }
  }

  function serializeWorkflowFromGraph() {
    if (!state.drawflowEditor) {
      return state.workflowConfig || { steps: [], links: [] };
    }

    try {
      const exported = state.drawflowEditor.export();
      const nodes = exported.drawflow?.Home?.data || {};

      const steps = [];
      const links = [];

      Object.entries(nodes).forEach(([drawflowId, node]) => {
        const nodeData = node.data || {};

        const customId = nodeData.nodeId ?? parseInt(drawflowId, 10);

        steps.push({
          tool: nodeData.tool,
          id: customId,
          condition: nodeData.condition ?? 'True',
          inputs: nodeData.inputs || {}
        });

        if (node.outputs) {
          Object.entries(node.outputs).forEach(([outputClass, outputData]) => {
            const connectionList = outputData?.connections;

            if (!Array.isArray(connectionList)) return;

            connectionList.forEach(conn => {
              const targetDrawflowId = String(conn.node);
              const targetNode = nodes[targetDrawflowId];

              const targetCustomId =
                targetNode?.data?.nodeId ?? parseInt(targetDrawflowId, 10);

              links.push({
                from: customId,
                to: targetCustomId
              });
            });
          });
        }
      });

      steps.sort((a, b) => Number(a.id) - Number(b.id));

      return { steps, links };
    } catch (e) {
      console.error('Failed to serialize workflow:', e);
      return state.workflowConfig || { steps: [], links: [] };
    }
  }

  function renderJsonEditor(container) {
    const textarea = window.DomUtils.el('textarea', {
      class: 'form-control workflow-json-editor',
      rows: 20,
      id: 'workflow-json-textarea'
    }, state.rawJsonText);

    const validationMsg = window.DomUtils.el('div', {
      class: `workflow-json-validation ${state.rawJsonValid ? 'valid' : 'invalid'} d-none`,
      id: 'workflow-json-validation'
    });

    textarea.addEventListener('input', () => {
      state.rawJsonText = textarea.value;

      try {
        JSON.parse(state.rawJsonText);
        state.rawJsonValid = true;
        validationMsg.classList.add('d-none');
        textarea.classList.remove('is-invalid');
      } catch (e) {
        state.rawJsonValid = false;
        validationMsg.textContent = `Invalid JSON: ${e.message}`;
        validationMsg.classList.remove('d-none');
        textarea.classList.add('is-invalid');
      }
    });

    container.append(textarea, validationMsg);
  }

  function destroyDrawflow() {
    if (state.drawflowEditor) {
      try {
        state.drawflowEditor.removeNodeId('all');
      } catch (e) {}

      state.drawflowEditor = null;
    }
  }

  // ─── Render: Runs List ────────────────────────────────────────────────
  function renderRunsList(container) {
    if (!container) return;
    window.DomUtils.clear(container);

    if (state.runsLoading) {
      container.append(
        window.DomUtils.el('div', { class: 'automations-loading' },
          window.DomUtils.el('i', { class: 'bi bi-arrow-repeat spin' }),
          ' Loading runs...'
        )
      );
      return;
    }

    if (!state.currentJobRuns.length) {
      container.append(
        window.DomUtils.el('div', { class: 'text-muted small' }, 'No execution history.')
      );
      return;
    }

    state.currentJobRuns.forEach(run => {
      const statusColor = STATUS_COLORS[run.status] || 'var(--muted)';

      const runEl = window.DomUtils.el('div', { class: 'job-run-item' },
        window.DomUtils.el('span', {
          class: 'cron-status-dot',
          style: `background-color: ${statusColor}`
        }),
        window.DomUtils.el('span', { class: 'job-run-status' }, run.status || 'unknown'),
        run.scheduled_start
          ? window.DomUtils.el('span', { class: 'job-run-time' }, formatTimestamp(run.scheduled_start))
          : null,
        run.result
          ? window.DomUtils.el('span', { class: 'job-run-result' },
              typeof run.result === 'string'
                ? run.result
                : JSON.stringify(run.result).slice(0, 100)
            )
          : null
      );

      container.append(runEl);
    });
  }

  // ─── Create / Edit Form ───────────────────────────────────────────────
  function openCreateForm() {
    if (state.draftForm) {
      renderJobForm(state.draftForm.existingJob);
      return;
    }

    state.currentJob = null;
    state.workflowMode = 'visual';
    state.workflowConfig = { steps: [], links: [] };
    state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
    state.rawJsonValid = true;
    state.cronPreset = 'daily';
    state.cronMode = 'preset';
    state.cronCustomDays = [];
    state.cronCustomDates = [];
    state.cronCustomTime = '09:00';
    state.cronDayOfMonth = 1;

    destroyDrawflow();
    fetchFormOptions();
    renderJobForm(null);
  }

  function openEditForm(job) {
    state.currentJob = job;
    state.workflowConfig = job.workflow_config || { steps: [], links: [] };
    state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
    state.rawJsonValid = true;
    state.workflowMode = 'visual';
    state.cronPreset = findPresetFromExpression(job.repeatation_expression) || 'custom';
    state.cronMode = state.cronPreset === 'custom' ? 'custom' : 'preset';

    destroyDrawflow();
    fetchFormOptions();
    renderJobForm(job);
  }

  function findPresetFromExpression(expr) {
    if (!expr) return null;

    const found = CRON_PRESETS.find(p => p.expression === expr);
    return found ? found.id : 'custom';
  }

  function renderJobForm(existingJob) {
    if (!elements.content) return;
    window.DomUtils.clear(elements.content);

    const isEdit = Boolean(existingJob);
    const title = isEdit ? `Edit: ${existingJob.name}` : 'Create New Job';

    const headerRow = window.DomUtils.el('div', {
      class: 'd-flex align-items-center justify-content-between mb-3'
    },
      window.DomUtils.el('button', {
        class: 'btn btn-sm btn-outline-secondary',
        type: 'button',
        id: 'form-back-btn'
      },
        window.DomUtils.el('i', { class: 'bi bi-arrow-left me-1' }),
        'Back'
      ),
      window.DomUtils.el('h3', { class: 'm-0' }, title),
      window.DomUtils.el('button', {
        class: 'btn btn-sm btn-outline-danger',
        type: 'button',
        id: 'form-reset-btn'
      },
        window.DomUtils.el('i', { class: 'bi bi-arrow-counterclockwise me-1' }),
        'Reset'
      )
    );

    elements.content.append(headerRow);

    document.getElementById('form-back-btn').addEventListener('click', () => {
      if (isEdit && existingJob.id) openJobDetails(existingJob.id);
      else {
        fetchJobList();
        showListView();
      }
    });

    document.getElementById('form-reset-btn').addEventListener('click', () => {
      state.draftForm = null;
      state.workflowConfig = { steps: [], links: [] };
      state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
      state.cronPreset = 'daily';
      state.cronMode = 'preset';
      state.cronCustomDays = [];
      state.cronCustomDates = [];
      state.cronCustomTime = '09:00';
      state.cronDayOfMonth = 1;
      state.connectionMetadata = {};

      destroyDrawflow();
      renderJobForm(existingJob);
    });

    if (state.formOptionsLoading) {
      elements.content.append(
        window.DomUtils.el('div', { class: 'automations-loading' },
          window.DomUtils.el('i', { class: 'bi bi-arrow-repeat spin' }),
          ' Loading form options...'
        )
      );
      return;
    }

    const form = window.DomUtils.el('div', { class: 'cron-job-form' });

    const basicSection = window.DomUtils.el('div', { class: 'form-section' },
      window.DomUtils.el('div', { class: 'form-section-title' }, 'Basic Information'),
      window.DomUtils.el('div', { class: 'form-group' },
        window.DomUtils.el('label', {}, 'Job Name'),
        window.DomUtils.el('input', {
          type: 'text',
          id: 'cron-name',
          value: existingJob?.name || '',
          placeholder: 'e.g., Daily Report'
        })
      ),
      window.DomUtils.el('div', { class: 'form-group' },
        window.DomUtils.el('label', {}, 'Description'),
        window.DomUtils.el('textarea', {
          id: 'cron-description',
          rows: 2,
          placeholder: 'What does this job do?'
        }, existingJob?.description || '')
      ),
      window.DomUtils.el('label', { class: 'form-check-inline-custom' },
        window.DomUtils.el('input', {
          type: 'checkbox',
          id: 'cron-enabled',
          checked: existingJob ? (existingJob.enabled ? 'checked' : undefined) : 'checked'
        }),
        window.DomUtils.el('span', {}, 'Enabled')
      )
    );

    form.append(basicSection);

    const scheduleSection = window.DomUtils.el('div', { class: 'form-section' },
      window.DomUtils.el('div', { class: 'form-section-title' }, 'Schedule'),
      window.DomUtils.el('div', { class: 'schedule-presets', id: 'schedule-presets' }),
      window.DomUtils.el('div', { class: 'schedule-options', id: 'schedule-options' })
    );

    form.append(scheduleSection);

    const priorities = state.formOptions?.periorities || Object.values(PRIORITY_MAP);
    const policies = state.formOptions?.misfire_policies || ['skip'];
    const currentPriority = existingJob ? (PRIORITY_MAP[existingJob.priority] || 'medium') : 'medium';

    const settingsSection = window.DomUtils.el('div', { class: 'form-section' },
      window.DomUtils.el('div', { class: 'form-section-title' }, 'Settings'),
      window.DomUtils.el('div', { class: 'form-row' },
        window.DomUtils.el('div', { class: 'form-group third' },
          window.DomUtils.el('label', {}, 'Priority'),
          window.DomUtils.el('select', { id: 'cron-priority' },
            ...priorities.map(p =>
              window.DomUtils.el('option', {
                value: p,
                selected: p === currentPriority ? 'selected' : undefined
              }, p)
            )
          )
        ),
        window.DomUtils.el('div', { class: 'form-group third' },
          window.DomUtils.el('label', {}, 'Misfire Policy'),
          window.DomUtils.el('select', { id: 'cron-misfire' },
            ...policies.map(p =>
              window.DomUtils.el('option', {
                value: p,
                selected: p === (existingJob?.misfire_policy || policies[0]) ? 'selected' : undefined
              }, p)
            )
          )
        ),
        window.DomUtils.el('div', { class: 'form-group third' },
          window.DomUtils.el('label', {}, 'Window (min)'),
          window.DomUtils.el('input', {
            type: 'number',
            id: 'cron-window',
            value: String(existingJob?.window_minutes ?? 10),
            min: 1
          })
        )
      ),
      window.DomUtils.el('div', { class: 'form-row' },
        window.DomUtils.el('div', { class: 'form-group third' },
          window.DomUtils.el('label', {}, 'Max Runs'),
          window.DomUtils.el('input', {
            type: 'number',
            id: 'cron-max-runs',
            value: String(existingJob?.max_runs ?? 20),
            min: 1
          })
        )
      )
    );

    form.append(settingsSection);

    const workflowSection = window.DomUtils.el('div', { class: 'form-section' },
      window.DomUtils.el('div', { class: 'form-section-title' }, 'Workflow'),
      window.DomUtils.el('div', { class: 'workflow-section-header' },
        window.DomUtils.el('div', { class: 'workflow-mode-toggle' },
          window.DomUtils.el('button', {
            class: `btn btn-sm ${state.workflowMode === 'visual' ? 'btn-primary' : 'btn-outline-secondary'}`,
            id: 'form-workflow-visual-btn',
            type: 'button'
          }, 'Visual'),
          window.DomUtils.el('button', {
            class: `btn btn-sm ${state.workflowMode === 'json' ? 'btn-primary' : 'btn-outline-secondary'}`,
            id: 'form-workflow-json-btn',
            type: 'button'
          }, 'Raw JSON')
        ),
        window.DomUtils.el('div', { class: 'workflow-actions' },
          window.DomUtils.el('button', {
            class: 'btn btn-sm btn-outline-secondary',
            id: 'workflow-orientation-btn',
            type: 'button',
            title: state.canvasOrientation === 'vertical'
              ? 'Flow: Top to Bottom'
              : 'Flow: Left to Right'
          },
            window.DomUtils.el('i', {
              class: state.canvasOrientation === 'vertical'
                ? 'bi bi-arrow-down-up'
                : 'bi bi-arrow-left-right'
            })
          ),
          window.DomUtils.el('button', {
            class: 'btn btn-sm btn-outline-secondary',
            id: 'workflow-fullscreen-btn',
            type: 'button',
            title: 'Fullscreen'
          },
            window.DomUtils.el('i', { class: 'bi bi-arrows-fullscreen' })
          )
        )
      ),
      window.DomUtils.el('div', {
        id: 'form-workflow-editor',
        class: 'workflow-editor-container'
      }),
      window.DomUtils.el('div', { class: 'workflow-connections-section mt-3' },
        window.DomUtils.el('h6', { class: 'text-muted mb-2' }, 'Connections'),
        window.DomUtils.el('div', {
          id: 'workflow-connections-list',
          class: 'connections-list'
        })
      )
    );

    form.append(workflowSection);

    const saveBtn = window.DomUtils.el('button', {
      class: 'btn btn-primary mt-3 w-100',
      id: 'cron-save-btn',
      type: 'button',
      disabled: state.saving ? 'disabled' : undefined
    }, state.saving ? 'Saving...' : (isEdit ? 'Update Job' : 'Create Job'));

    form.append(saveBtn);

    elements.content.append(form);

    renderSchedulePresets();

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        renderFormWorkflowEditor();
      });
    });

    const fVisualBtn = document.getElementById('form-workflow-visual-btn');
    const fJsonBtn = document.getElementById('form-workflow-json-btn');
    const fullscreenBtn = document.getElementById('workflow-fullscreen-btn');
    const orientationBtn = document.getElementById('workflow-orientation-btn');

    if (fVisualBtn) {
      fVisualBtn.addEventListener('click', () => {
        if (state.workflowMode === 'json') {
          try {
            state.workflowConfig = JSON.parse(state.rawJsonText);
          } catch (e) {}
        }

        state.workflowMode = 'visual';
        renderJobForm(existingJob);
      });
    }

    if (fJsonBtn) {
      fJsonBtn.addEventListener('click', () => {
        if (state.workflowMode === 'visual') {
          state.workflowConfig = serializeWorkflowFromGraph();
          state.rawJsonText = JSON.stringify(state.workflowConfig, null, 2);
        }

        state.workflowMode = 'json';
        renderJobForm(existingJob);
      });
    }

    if (fullscreenBtn) {
      fullscreenBtn.addEventListener('click', () => {
        const container = document.getElementById('form-workflow-editor');

        if (container) {
          const isFs = container.classList.toggle('fullscreen');

          fullscreenBtn.innerHTML = isFs
            ? '<i class="bi bi-arrows-angle-contract"></i> Exit'
            : '<i class="bi bi-arrows-fullscreen"></i>';
        }
      });
    }

     if (orientationBtn) orientationBtn.addEventListener('click', () => {
      state.canvasOrientation =
        state.canvasOrientation === 'horizontal' ? 'vertical' : 'horizontal';

      const wrapper = document.querySelector('.drawflow-wrapper');
      if (wrapper) {
        wrapper.classList.toggle(
          'vertical',
          state.canvasOrientation === 'vertical'
        );
      }

      const icon = orientationBtn.querySelector('i');
      if (icon) {
        icon.className = state.canvasOrientation === 'vertical'
          ? 'bi bi-arrow-down-up'
          : 'bi bi-arrow-left-right';
      }

      orientationBtn.title = state.canvasOrientation === 'vertical'
        ? 'Flow: Top to Bottom'
        : 'Flow: Left to Right';

      // Recalculate the full dependency-aware layout instead of swapping X/Y
      const workflow = serializeWorkflowFromGraph();

      const positions = calculateNodePositions(
        workflow.steps || [],
        workflow.links || [],
        state.canvasOrientation
      );

      const data = getDrawflowHomeData();

      Object.entries(data).forEach(([drawflowId, node]) => {
        const customId = String(node?.data?.nodeId ?? drawflowId);
        const pos = positions[customId];

        if (!pos) return;

        node.pos_x = pos.x;
        node.pos_y = pos.y;

        const nodeEl = getDrawflowNodeElement(drawflowId);

        if (nodeEl) {
          nodeEl.style.left = `${pos.x}px`;
          nodeEl.style.top = `${pos.y}px`;
        }
      });

      scheduleConnectionRefresh();
    });

    saveBtn.addEventListener('click', () => {
      const payload = collectFormData(existingJob);
      if (!payload) return;

      state.draftForm = { existingJob, payload };

      if (isEdit) submitUpdateJob(payload);
      else submitAddJob(payload);
    });
  }

  function renderFormWorkflowEditor() {
    const container = document.getElementById('form-workflow-editor');
    if (!container) return;

    window.DomUtils.clear(container);

    if (state.workflowMode === 'visual') renderDrawflowEditor(container);
    else renderJsonEditor(container);
  }

  function generateCronExpression() {
    const preset = state.cronPreset;

    if (preset === 'every_minute') return '* * * * *';
    if (preset === 'hourly') return '0 * * * *';

    if (preset === 'daily') {
      const time = document.getElementById('cron-daily-time')?.value || '09:00';
      const [h, m] = time.split(':').map(Number);
      return `${m} ${h} * * *`;
    }

    if (
      preset === 'weekly' ||
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].includes(preset)
    ) {
      const time = document.getElementById('cron-week-time')?.value || '09:00';
      const [h, m] = time.split(':').map(Number);
      const days = state.cronCustomDays.length ? state.cronCustomDays.join(',') : '*';
      return `${m} ${h} * * ${days}`;
    }

    if (preset === 'monthly') {
      const day = parseInt(document.getElementById('cron-month-day')?.value) || 1;
      const time = document.getElementById('cron-month-time')?.value || '09:00';
      const [h, m] = time.split(':').map(Number);
      return `${m} ${h} ${day} * *`;
    }

    if (preset === 'custom') {
      if (state.cronCustomDates.length > 0) {
        const first = new Date(state.cronCustomDates[0]);
        return `${first.getMinutes()} ${first.getHours()} ${first.getDate()} ${first.getMonth() + 1} *`;
      }

      return '0 9 * * *';
    }

    return '0 9 * * *';
  }

  function collectFormData(existingJob) {
    const name = document.getElementById('cron-name')?.value?.trim();
    const description = document.getElementById('cron-description')?.value?.trim() || '';
    const enabled = document.getElementById('cron-enabled')?.checked ?? true;
    const priority = document.getElementById('cron-priority')?.value || 'medium';
    const misfirePolicy = document.getElementById('cron-misfire')?.value || 'skip';
    const windowMinutes = parseInt(document.getElementById('cron-window')?.value) || 10;
    const maxRuns = parseInt(document.getElementById('cron-max-runs')?.value) || 20;

    if (!name) {
      window.DomUtils.toast('Job name is required.', 'warning');
      return null;
    }

    const expression = generateCronExpression();

    let workflowConfig = state.workflowConfig;

    if (state.workflowMode === 'json') {
      try {
        workflowConfig = JSON.parse(state.rawJsonText);
      } catch (e) {
        window.DomUtils.toast('Invalid workflow JSON.', 'danger');
        return null;
      }
    } else if (state.workflowMode === 'visual') {
      workflowConfig = serializeWorkflowFromGraph();
    }

    const payload = {
      name,
      description,
      enabled,
      priority,
      workflow_config: workflowConfig,
      misfire_policy: misfirePolicy,
      repeatation_expression: expression,
      window_minutes: windowMinutes,
      max_runs: maxRuns,
    };

    if (existingJob && existingJob.id) payload.id = existingJob.id;

    return payload;
  }

  // ─── Confirmations ────────────────────────────────────────────────────
  function confirmDelete(jobId) {
    const job = state.jobs.find(j => j.id === jobId) || state.currentJob;
    const jobName = job?.name || jobId;

    const body = window.DomUtils.el('div', {},
      window.DomUtils.el('p', {}, 'Are you sure you want to delete this job?'),
      window.DomUtils.el('p', { class: 'fw-bold' }, jobName),
      window.DomUtils.el('p', { class: 'text-muted small' }, `ID: ${jobId}`)
    );

    const deleteBtn = window.DomUtils.el('button', { class: 'btn btn-danger', type: 'button' }, 'Delete');
    const cancelBtn = window.DomUtils.el('button', { class: 'btn btn-outline-secondary', type: 'button' }, 'Cancel');

    const modal = window.DomUtils.showModal({
      title: 'Delete Cron Job',
      body,
      footer: window.DomUtils.el('div', { class: 'd-flex gap-2 justify-content-end w-100' },
        cancelBtn,
        deleteBtn
      )
    });

    cancelBtn.addEventListener('click', () => modal.close());
    deleteBtn.addEventListener('click', () => {
      modal.close();
      submitDeleteJob(jobId);
    });
  }

  function confirmExecute(jobId) {
    const job = state.jobs.find(j => j.id === jobId) || state.currentJob;

    const body = window.DomUtils.el('div', {},
      window.DomUtils.el('p', {}, 'Execute this job immediately?'),
      window.DomUtils.el('p', { class: 'fw-bold' }, job?.name || jobId)
    );

    const execBtn = window.DomUtils.el('button', { class: 'btn btn-success', type: 'button' }, 'Execute');
    const cancelBtn = window.DomUtils.el('button', { class: 'btn btn-outline-secondary', type: 'button' }, 'Cancel');

    const modal = window.DomUtils.showModal({
      title: 'Execute Cron Job',
      body,
      footer: window.DomUtils.el('div', { class: 'd-flex gap-2 justify-content-end w-100' },
        cancelBtn,
        execBtn
      )
    });

    cancelBtn.addEventListener('click', () => modal.close());
    execBtn.addEventListener('click', () => {
      modal.close();
      submitExecuteJob(jobId);
      window.DomUtils.toast('Executing job...', 'info');
    });
  }

  // ─── Utilities ────────────────────────────────────────────────────────
  function formatTimestamp(ts) {
    if (!ts) return '—';

    try {
      const date = new Date(ts);
      if (isNaN(date.getTime())) return String(ts);
      return date.toLocaleString();
    } catch {
      return String(ts);
    }
  }

  function renderCurrentView() {
    if (state.currentJobId && state.currentJob) renderJobDetailView();
    else renderListView();
  }

  function renderSchedulePresets() {
    const container = document.getElementById('schedule-presets');
    if (!container) return;

    window.DomUtils.clear(container);

    CRON_PRESETS.forEach(preset => {
      const btn = window.DomUtils.el('button', {
        class: `schedule-preset-btn ${state.cronPreset === preset.id ? 'selected' : ''}`,
        type: 'button',
        'data-preset': preset.id
      }, preset.label);

      btn.addEventListener('click', () => {
        state.cronPreset = preset.id;
        state.cronMode = preset.id === 'custom' ? 'custom' : 'preset';

        container.querySelectorAll('.schedule-preset-btn').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');

        renderScheduleOptions();
      });

      container.append(btn);
    });

    renderScheduleOptions();
  }

  function renderScheduleOptions() {
    const container = document.getElementById('schedule-options');
    if (!container) return;

    window.DomUtils.clear(container);

    const preset = state.cronPreset;

    if (preset === 'custom') {
      container.append(
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Select Dates & Times'),
          window.DomUtils.el('input', {
            type: 'datetime-local',
            id: 'cron-custom-datetime',
            class: 'mb-2'
          }),
          window.DomUtils.el('button', {
            class: 'btn btn-sm btn-outline-primary',
            type: 'button',
            id: 'cron-add-date-btn'
          },
            window.DomUtils.el('i', { class: 'bi bi-plus me-1' }),
            'Add Date'
          ),
          window.DomUtils.el('div', {
            class: 'schedule-dates-list',
            id: 'cron-dates-list'
          })
        )
      );

      renderCustomDates();

      document.getElementById('cron-add-date-btn')?.addEventListener('click', () => {
        const dtInput = document.getElementById('cron-custom-datetime');

        if (dtInput && dtInput.value) {
          state.cronCustomDates.push(dtInput.value);
          dtInput.value = '';
          renderCustomDates();
        }
      });

    } else if (
      preset === 'weekly' ||
      preset === 'monday' ||
      preset === 'tuesday' ||
      preset === 'wednesday' ||
      preset === 'thursday' ||
      preset === 'friday' ||
      preset === 'saturday' ||
      preset === 'sunday'
    ) {
      container.append(
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Days of Week'),
          window.DomUtils.el('div', {
            class: 'schedule-day-grid',
            id: 'cron-week-days'
          })
        ),
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Time'),
          window.DomUtils.el('input', {
            type: 'time',
            id: 'cron-week-time',
            value: state.cronCustomTime || '09:00'
          })
        )
      );

      const daysGrid = document.getElementById('cron-week-days');

      DAY_NAMES.forEach((day, i) => {
        const btn = window.DomUtils.el('button', {
          class: `schedule-day-btn ${state.cronCustomDays.includes(i) ? 'selected' : ''}`,
          type: 'button',
          'data-day': i
        }, day.slice(0, 2));

        btn.addEventListener('click', () => {
          btn.classList.toggle('selected');

          if (state.cronCustomDays.includes(i)) {
            state.cronCustomDays = state.cronCustomDays.filter(d => d !== i);
          } else {
            state.cronCustomDays.push(i);
          }
        });

        daysGrid.append(btn);
      });

    } else if (preset === 'monthly') {
      container.append(
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Day of Month'),
          window.DomUtils.el('input', {
            type: 'number',
            id: 'cron-month-day',
            min: 1,
            max: 31,
            value: String(state.cronDayOfMonth || 1)
          })
        ),
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Time'),
          window.DomUtils.el('input', {
            type: 'time',
            id: 'cron-month-time',
            value: state.cronCustomTime || '09:00'
          })
        )
      );

    } else if (preset === 'daily') {
      container.append(
        window.DomUtils.el('div', { class: 'form-group' },
          window.DomUtils.el('label', {}, 'Time'),
          window.DomUtils.el('input', {
            type: 'time',
            id: 'cron-daily-time',
            value: state.cronCustomTime || '09:00'
          })
        )
      );

    } else if (preset === 'hourly') {
      container.append(
        window.DomUtils.el('div', { class: 'text-muted small' },
          'Runs at the start of every hour.'
        )
      );
    } else if (preset === 'every_minute') {
      container.append(
        window.DomUtils.el('div', { class: 'text-muted small' },
          'Runs every minute.'
        )
      );
    }
  }

  function renderCustomDates() {
    const listEl = document.getElementById('cron-dates-list');
    if (!listEl) return;

    window.DomUtils.clear(listEl);

    state.cronCustomDates.forEach((dt, index) => {
      const chip = window.DomUtils.el('div', { class: 'schedule-date-chip' },
        window.DomUtils.el('span', {}, new Date(dt).toLocaleString()),
        window.DomUtils.el('button', { type: 'button' }, '×')
      );

      chip.querySelector('button').addEventListener('click', () => {
        state.cronCustomDates.splice(index, 1);
        renderCustomDates();
      });

      listEl.append(chip);
    });
  }

  // ─── Public API ───────────────────────────────────────────────────────
  window.Automations = {
    init,
    open,
    close
  };
})();