"""Fareed automation runner (single application process / one scheduler).

Requires existing PostgreSQL cron_jobs and job_runs tables and AgentTool.py.
Scheduled executions consume max_runs; explicit manual tests do not.
"""
import asyncio
import inspect
import json
import logging
import os
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID

from croniter import croniter
from psycopg.types.json import Jsonb
from tools.DB import DB, dict_row
from tools.Tool import Tool
from tools.AgentTool import start_chat_loop
import tools
import utils.result_expression as parser

log = logging.getLogger(__name__)
DEFAULT_MODEL = 'gpt-5.6-luna'


def field(name, type_, required=False, default=None):
    return {'name': name, 'type': type_, 'required': required, 'default': default}


tools_data = {
    'tools_pack': {
        'function': Tool.tools_pack, 'name': 'tools_pack',
        'description': 'Tool packages that Agent can use',
        'input_schema': [field('pack_names', 'array', True, []),
                         field('modelName', 'string', True, DEFAULT_MODEL)],
    },
    'time': {
        'function': tools.time, 'name': 'time',
        'description': 'Get current local time', 'input_schema': [],
    },
    'agent': {
        'function': start_chat_loop, 'name': 'agent',
        'description': 'Run a non-streaming AI agent and return its final response.',
        'input_schema': [
            field('system_message', 'string', default=''),
            field('history', 'json', default=[]),
            field('user_message', 'string', default=''),
            field('model_name', 'string', True, DEFAULT_MODEL),
            field('effort', 'string', default='none'),
            field('tools_schema', 'json', default=[]),
            field('allow_dynamic_tools', 'boolean', default=True),
            field('max_rounds', 'number', default=12),
            field('timeout', 'number', default=180),
        ],
    },
}

jobs_queue = {}
_scheduler_tasks = []
_db_lock = asyncio.Lock()


def json_safe(value):
    """Convert database rows and tool outputs to JSON-compatible values."""
    def default(obj):
        if isinstance(obj, (datetime, date)):
            return obj.isoformat()
        if isinstance(obj, (UUID, Decimal)):
            return str(obj)
        raise TypeError(f'Unsupported JSON value: {type(obj).__name__}')
    return json.loads(json.dumps(value, default=default, ensure_ascii=False, allow_nan=False))


def _node_id(value):
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError(f'Invalid node ID: {value!r}')
    try:
        result = int(value)
    except ValueError:
        raise ValueError(f'Invalid node ID: {value!r}') from None
    if result < 0:
        raise ValueError('Node IDs must be non-negative integers')
    return result


def _graph(config):
    if not isinstance(config, dict) or not isinstance(config.get('steps'), list):
        raise ValueError('workflow_config.steps must be an array')
    if not config['steps']:
        raise ValueError('Workflow must have at least one node')
    links = config.get('links', [])
    if not isinstance(links, list):
        raise ValueError('workflow_config.links must be an array')
    nodes = {}
    for step in config['steps']:
        if not isinstance(step, dict):
            raise ValueError('Each step must be an object')
        node_id = _node_id(step.get('id'))
        if node_id in nodes:
            raise ValueError(f'Duplicate node ID #{node_id}')
        if step.get('tool') not in tools_data:
            raise ValueError(f'Unknown tool: {step.get("tool")}')
        if not isinstance(step.get('inputs', {}), dict):
            raise ValueError(f'Inputs for #{node_id} must be an object')
        nodes[node_id] = step
    deps = {node_id: set() for node_id in nodes}
    for link in links:
        if not isinstance(link, dict):
            raise ValueError('Each link must be an object')
        src = _node_id(link.get('source', link.get('from')))
        dst = _node_id(link.get('target', link.get('to')))
        if src not in nodes or dst not in nodes:
            raise ValueError(f'Link #{src} -> #{dst} references a missing node')
        deps[dst].add(src)
    # Reject cycles before any tool can have side effects.
    visited = set()
    while len(visited) < len(nodes):
        ready = {n for n in nodes if n not in visited and deps[n] <= visited}
        if not ready:
            raise ValueError('Workflow contains a dependency cycle')
        visited.update(ready)
    return nodes, deps


def _eval(expression, results):
    # The original parser uses a global results dict. Its evaluation is fully
    # synchronous; swapping/restoring without await isolates concurrent runs.
    old_results = parser.results
    try:
        parser.results = results
        return parser.evaluate_expression(expression)
    finally:
        parser.results = old_results


def _resolve(value, results, field_type=None):
    # The UI may already have converted arrays, booleans, numbers or objects.
    if isinstance(value, list):
        return [_resolve(v, results) for v in value]
    if isinstance(value, dict):
        return {k: _resolve(v, results) for k, v in value.items()}
    if not isinstance(value, str):
        return value
    source = value.strip()
    if not source:
        return value
    if source.startswith('='):
        return _eval(source[1:].strip(), results)
    # Bare strings are valid UI inputs. Explicit #ID expressions and quoted
    # literals retain their original meaning. JSON fields accept JSON as well.
    if source.startswith(('#', "'", '"')):
        return _eval(source, results)
    if field_type == 'string' or field_type is None:
        return value
    if field_type == 'json':
        try:
            return json.loads(source)
        except json.JSONDecodeError:
            if source.startswith(('[', '{', '(')):
                return _eval(source, results)
            return value
    if field_type == 'array':
        if source.startswith(('[', '(')):
            return _eval(source, results)
        return [v.strip() for v in source.split(',') if v.strip()]
    return _eval(source, results)


def _arguments(step, results):
    tool = tools_data[step['tool']]
    inputs = step.get('inputs', {})
    schema = {f['name']: f for f in tool.get('input_schema', [])}
    unknown = set(inputs) - set(schema)
    if unknown:
        raise ValueError(f'Unknown inputs for {step["tool"]}: {sorted(unknown)}')
    args = {}
    for key, spec in schema.items():
        raw = inputs.get(key, deepcopy(spec.get('default')))
        if raw is None or (raw == '' and (spec['type'] in ('number', 'boolean', 'array', 'json') or spec.get('required'))):
            raw = deepcopy(spec.get('default'))
        if raw is None:
            if spec.get('required'):
                raise ValueError(f'Missing required input: {key}')
            continue
        val = _resolve(raw, results, spec['type'])
        if spec.get('required') and val in (None, '', []):
            raise ValueError(f'Missing required input: {key}')
        args[key] = val
    if step['tool'] == 'agent':
        # Avoid adding an empty user message when history supplies the prompt.
        for key in ('system_message', 'user_message'):
            if args.get(key) == '':
                args.pop(key, None)
    return args


async def planner(workflow_config):
    """Run a DAG sequentially; return per-node result/status with integer IDs.

    Links are hard prerequisites: skipped/failed predecessors block descendants.
    Independent branches still run. False conditions alone are not errors.
    """
    results = {}
    try:
        nodes, deps = _graph(workflow_config)
    except Exception as exc:
        return {'status': 'error', 'results': {}, 'error': str(exc)}
    while len(results) < len(nodes):
        for node_id, step in nodes.items():
            if node_id in results or not deps[node_id] <= results.keys():
                continue
            if any(results[d]['status'] != 'success' for d in deps[node_id]):
                results[node_id] = {'status': 'dependency_mismatch', 'result': None}
                continue
            try:
                condition = step.get('condition', 'True')
                condition = _eval(condition, results) if isinstance(condition, str) else condition
                if not condition:
                    results[node_id] = {'status': 'condition_mismatch', 'result': None}
                    continue
                func = tools_data[step['tool']]['function']
                args = _arguments(step, results)
                result = func.invoke(input=args) if hasattr(func, 'invoke') else func(**args)
                if inspect.isawaitable(result):
                    result = await result
                # Validate serialization now, preserve raw result for references.
                json_safe(result)
                results[node_id] = {'status': 'success', 'result': result}
            except Exception as exc:
                log.exception('Workflow node #%s failed', node_id)
                results[node_id] = {'status': 'error', 'result': str(exc)}
    status = 'error' if any(r['status'] == 'error' for r in results.values()) else 'success'
    return {'status': status, 'results': results}


def get_next_run_utc(expression, base_time=None, second_at_beginning=False):
    base_time = base_time or datetime.now(timezone.utc)
    if base_time.tzinfo is None or base_time.utcoffset() is None:
        raise ValueError('base_time must be timezone-aware')
    return croniter(expression, base_time.astimezone(timezone.utc),
                    second_at_beginning=second_at_beginning).get_next(datetime).astimezone(timezone.utc)


def _validate_job(workflow_config, misfire_policy, expression, window_minutes, max_runs):
    _graph(workflow_config)
    if misfire_policy != 'skip':
        raise ValueError('Only the skip misfire policy is currently supported')
    get_next_run_utc(expression)
    if not isinstance(window_minutes, int) or isinstance(window_minutes, bool) or window_minutes <= 0:
        raise ValueError('window_minutes must be a positive integer')
    if not isinstance(max_runs, int) or isinstance(max_runs, bool) or max_runs < 0:
        raise ValueError('max_runs must be a non-negative integer')


async def _schedule_next(cursor, job_id, decrease=False):
    # All callers already hold the process lock and a transaction.
    if decrease:
        await cursor.execute('UPDATE cron_jobs SET max_runs = GREATEST(max_runs - 1, 0) WHERE id = %s', (job_id,))
    await cursor.execute('SELECT * FROM cron_jobs WHERE id = %s FOR UPDATE', (job_id,))
    job = await cursor.fetchone()
    if not job or not job['enabled'] or job['max_runs'] < 1:
        return
    await cursor.execute("SELECT id FROM job_runs WHERE job_id = %s AND status IN ('idle','queued','running') LIMIT 1", (job_id,))
    if await cursor.fetchone():
        return
    next_time = get_next_run_utc(job['repeatation_expression'])
    await cursor.execute("""
        INSERT INTO job_runs (
            job_id,
            status,
            scheduled_window_start_at,
            scheduled_window_end_at,
            workflow_config
        )
        VALUES (%s, 'idle', %s, %s, %s)
    """, (
        job_id,
        next_time,
        next_time + timedelta(minutes=job["window_minutes"]),
        Jsonb(job["workflow_config"])
    ))


async def save_next_run(run_id, decrease=True):
    # Original public argument name is retained; run_id actually means job ID.
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await _schedule_next(cursor, run_id, decrease)


async def _poll_jobs():
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            # Expired jobs must be processed even if the poller never queued them.
            await cursor.execute("""UPDATE job_runs SET status='missed', finished_at=NOW()
                WHERE status IN ('idle','queued') AND scheduled_window_end_at <= NOW()
                RETURNING id, job_id""")
            missed = await cursor.fetchall()
            for job_id in {r['job_id'] for r in missed}:
                await _schedule_next(cursor, job_id)
            await cursor.execute("""SELECT j.id AS run_id,j.job_id,j.scheduled_window_end_at,
                c.priority,c.workflow_config,c.misfire_policy,c.window_minutes,c.repeatation_expression
                FROM job_runs j JOIN cron_jobs c ON j.job_id=c.id
                WHERE j.status='idle' AND j.scheduled_window_start_at <= NOW()
                AND j.scheduled_window_end_at > NOW() AND c.enabled=true AND c.max_runs > 0
                AND NOT EXISTS (SELECT 1 FROM job_runs r WHERE r.job_id=j.job_id AND r.status='running')
                ORDER BY c.priority DESC, j.scheduled_window_end_at
                FOR UPDATE OF j SKIP LOCKED""")
            jobs = await cursor.fetchall()
            if jobs:
                await cursor.execute("UPDATE job_runs SET status='queued' WHERE id=ANY(%s)", ([j['run_id'] for j in jobs],))
    # No await between transaction completion and updating the local queue.
    for row in missed:
        jobs_queue.pop(row['id'], None)
    for job in jobs:
        jobs_queue[job['run_id']] = job


async def get_jobs():
    try:
        interval = float(os.getenv('SCHEDULER_GAP_INTERVAL', '1'))
        if interval <= 0:
            raise ValueError
    except ValueError:
        interval = 1.0
    while True:
        try:
            await _poll_jobs()
        except Exception:
            log.exception('Automation poll failed')
        await asyncio.sleep(interval)


async def _finish_run(run_id, job_id, workflow, result, scheduled):
    # Atomic completion and next-run creation. Manual runs are extra tests; recover an expired pending schedule if necessary.
    output = json_safe(result['results'])
    if result.get('error'):
        output['_error'] = result['error']
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute("""UPDATE job_runs SET status=%s,finished_at=NOW(),results=%s,workflow_config=%s
                WHERE id=%s AND status='running' RETURNING id""",
                (result['status'], Jsonb(output), Jsonb(json_safe(workflow)), run_id))
            if await cursor.fetchone() is None:
                raise RuntimeError('Run is no longer running')
            await _schedule_next(cursor, job_id, decrease=scheduled)
    return {'id': json_safe(run_id), 'job_id': json_safe(job_id), 'status': result['status'], 'results': output}


async def _run(run_id, job_id, workflow, scheduled):
    try:
        result = await planner(workflow)
    except Exception as exc:
        log.exception('Automation run failed')
        result = {'status': 'error', 'results': {}, 'error': str(exc)}
    return await _finish_run(run_id, job_id, workflow, result, scheduled)


async def _claim_scheduled(run_id):
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute("""SELECT j.id AS run_id,j.job_id,j.scheduled_window_end_at,j.status,
                c.enabled,c.max_runs,c.workflow_config FROM job_runs j JOIN cron_jobs c ON c.id=j.job_id
                WHERE j.id=%s FOR UPDATE OF j""", (run_id,))
            job = await cursor.fetchone()
            if not job or job['status'] != 'queued':
                return None
            if not job['enabled'] or job['max_runs'] < 1:
                await cursor.execute("DELETE FROM job_runs WHERE id=%s AND status='queued'", (run_id,))
                return None
            if job['scheduled_window_end_at'] <= datetime.now(timezone.utc):
                await cursor.execute("UPDATE job_runs SET status='missed',finished_at=NOW() WHERE id=%s", (run_id,))
                await _schedule_next(cursor, job['job_id'])
                return None
            await cursor.execute("SELECT id FROM job_runs WHERE job_id=%s AND status='running' LIMIT 1", (job['job_id'],))
            if await cursor.fetchone():
                await cursor.execute("UPDATE job_runs SET status='idle' WHERE id=%s", (run_id,))
                return None
            await cursor.execute("UPDATE job_runs SET status='running',started_at=NOW(),workflow_config=%s WHERE id=%s",
                                 (Jsonb(job['workflow_config']), run_id))
            return job


async def start_scheduler():
    while True:
        if not jobs_queue:
            await asyncio.sleep(0.1)
            continue
        run_id = min(jobs_queue, key=lambda k: (-jobs_queue[k]['priority'], jobs_queue[k]['scheduled_window_end_at']))
        try:
            job = await _claim_scheduled(run_id)
        except Exception:
            log.exception('Failed to claim scheduled run %s', run_id)
            await asyncio.sleep(1)
            continue
        jobs_queue.pop(run_id, None)
        if job:
            try:
                await _run(run_id, job['job_id'], job['workflow_config'], scheduled=True)
            except Exception:
                # Do not retry side-effecting tools if writing the result failed.
                log.exception('Failed to finalize run %s; restart recovery may be required', run_id)


async def apply_misfire_policy(job):
    if job.get('misfire_policy') != 'skip':
        raise ValueError('Unsupported misfire policy')
    return None  # Actual skip handling is performed by poll/claim/recovery.


async def init():
    if any(not task.done() for task in _scheduler_tasks):
        return list(_scheduler_tasks)
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute("""UPDATE job_runs SET status='error',finished_at=NOW()
                WHERE status='running' RETURNING job_id""")
            interrupted = await cursor.fetchall()
            await cursor.execute("""UPDATE job_runs SET status='idle' WHERE status='queued'
                AND scheduled_window_end_at > NOW()""")
            await cursor.execute("""UPDATE job_runs SET status='missed',finished_at=NOW()
                WHERE status IN ('queued','idle') AND scheduled_window_end_at <= NOW()
                RETURNING job_id""")
            expired = await cursor.fetchall()
            # Recover any enabled job lacking a pending run (including a job
            # saved before a crash). No decrement for interrupted manual tests;
            # without a run-kind column we conservatively do not decrement any.
            await cursor.execute('SELECT id FROM cron_jobs WHERE enabled=true AND max_runs > 0')
            active = await cursor.fetchall()
            for job_id in {r['job_id'] for r in interrupted + expired} | {r['id'] for r in active}:
                await _schedule_next(cursor, job_id)
    jobs_queue.clear()
    _scheduler_tasks[:] = [asyncio.create_task(get_jobs()), asyncio.create_task(start_scheduler())]
    return list(_scheduler_tasks)


async def shutdown():
    for task in _scheduler_tasks:
        task.cancel()
    await asyncio.gather(*_scheduler_tasks, return_exceptions=True)
    _scheduler_tasks.clear()


async def add_cron_job(name, description, enabled, priority, workflow_config, misfire_policy,
                       repeatation_expression, window_minutes, max_runs):
    _validate_job(workflow_config, misfire_policy, repeatation_expression, window_minutes, max_runs)
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute("""INSERT INTO cron_jobs (name,description,enabled,priority,workflow_config,
                misfire_policy,repeatation_expression,window_minutes,max_runs)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
                (name, description, enabled, priority, Jsonb(workflow_config), misfire_policy,
                 repeatation_expression, window_minutes, max_runs))
            job = await cursor.fetchone()
            await _schedule_next(cursor, job['id'])
    return json_safe(job)


async def get_job_runs(job_id, filter=None):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            query = """SELECT *, scheduled_window_start_at AS scheduled_start, results AS result
                FROM job_runs WHERE job_id=%s"""
            args = [job_id]
            if filter:
                query += ' AND status::text = ANY(%s)'
                args.append(list(filter))
            await cursor.execute(query + ' ORDER BY scheduled_window_start_at DESC, id DESC', args)
            runs = await cursor.fetchall()
    return json_safe(runs)


async def get_cron_job(id):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute('SELECT * FROM cron_jobs WHERE id=%s', (id,))
            job = await cursor.fetchone()
    if not job:
        raise ValueError('Cron job not found')
    job['runs'] = await get_job_runs(id)
    job['status'] = job['runs'][0]['status'] if job['runs'] else None
    return json_safe(job)


def get_cron_job_form():
    return {'periorities': ['very low', 'low', 'medium', 'high', 'very high'],
            'misfire_policies': ['skip'],
            'tools': [{k: deepcopy(v[k]) for k in ('name','description','input_schema')} for v in tools_data.values()],
            'additional_tools': []}


async def _assert_not_running(cursor, job_id):
    await cursor.execute("SELECT id FROM job_runs WHERE job_id=%s AND status='running' LIMIT 1", (job_id,))
    if await cursor.fetchone():
        raise ValueError('Cron job is already running')


async def update_cron_job(id, name, description, enabled, priority, workflow_config, misfire_policy,
                          repeatation_expression, window_minutes, max_runs):
    _validate_job(workflow_config, misfire_policy, repeatation_expression, window_minutes, max_runs)
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await _assert_not_running(cursor, id)
            await cursor.execute("""UPDATE cron_jobs SET name=%s,description=%s,enabled=%s,priority=%s,
                workflow_config=%s,misfire_policy=%s,repeatation_expression=%s,window_minutes=%s,max_runs=%s
                WHERE id=%s RETURNING *""",
                (name,description,enabled,priority,Jsonb(workflow_config),misfire_policy,
                 repeatation_expression,window_minutes,max_runs,id))
            job = await cursor.fetchone()
            if not job:
                raise ValueError('Cron job not found')
            await cursor.execute("DELETE FROM job_runs WHERE job_id=%s AND status IN ('idle','queued') RETURNING id", (id,))
            removed = await cursor.fetchall()
            await _schedule_next(cursor, id)
    for row in removed:
        jobs_queue.pop(row['id'], None)
    return json_safe(job)


async def delete_cron_job(id):
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await _assert_not_running(cursor, id)
            # Delete dependent history explicitly; works without ON DELETE CASCADE.
            await cursor.execute('DELETE FROM job_runs WHERE job_id=%s RETURNING id', (id,))
            removed = await cursor.fetchall()
            await cursor.execute('DELETE FROM cron_jobs WHERE id=%s RETURNING id,name', (id,))
            job = await cursor.fetchone()
            if not job:
                raise ValueError('Cron job not found')
    for row in removed:
        jobs_queue.pop(row['id'], None)
    return json_safe(job)


async def execute_cron_job(job_id):
    """Run saved workflow now and record it; no max_runs decrement or reschedule."""
    async with _db_lock, DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute('SELECT * FROM cron_jobs WHERE id=%s FOR UPDATE', (job_id,))
            job = await cursor.fetchone()
            if not job:
                raise ValueError('Cron job not found')
            await _assert_not_running(cursor, job_id)
            now = datetime.now(timezone.utc)
            await cursor.execute("""INSERT INTO job_runs (job_id,status,scheduled_window_start_at,
                scheduled_window_end_at,started_at,workflow_config)
                VALUES (%s,'running',%s,%s,NOW(),%s) RETURNING id""",
                (job_id, now, now + timedelta(minutes=job['window_minutes']), Jsonb(job['workflow_config'])))
            run = await cursor.fetchone()
    return await _run(run['id'], job_id, job['workflow_config'], scheduled=False)


_SORTS = {'name':'c.name ASC', 'name_reverse':'c.name DESC', 'enabled':'c.enabled ASC',
          'enabled_reverse':'c.enabled DESC','priority':'c.priority ASC','priority_reverse':'c.priority DESC',
          'status':'j.status ASC','status_reverse':'j.status DESC', 'starts_at':'j.scheduled_window_start_at ASC NULLS LAST',
          'starts_at_reverse':'j.scheduled_window_start_at DESC NULLS LAST', 'next run':'j.scheduled_window_start_at ASC NULLS LAST'}


async def cron_job_list(limit, offset, sort, search):
    limit = max(1, min(int(limit), 100))
    offset = max(0, int(offset))
    order = _SORTS.get(sort, _SORTS['starts_at'])
    search = ' '.join(search) if isinstance(search, list) else str(search or '')
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(f"""SELECT c.id,c.name,c.enabled,c.priority,
                j.scheduled_window_start_at AS starts_at,j.status
                FROM cron_jobs c LEFT JOIN LATERAL (
                    SELECT r.* FROM job_runs r WHERE r.job_id=c.id
                    ORDER BY CASE WHEN r.status='running' THEN 0 WHEN r.status IN ('idle','queued') THEN 1 ELSE 2 END,
                    CASE WHEN r.status IN ('idle','queued') THEN r.scheduled_window_start_at END ASC NULLS LAST,
                    r.id DESC LIMIT 1
                ) j ON TRUE WHERE c.name ILIKE %s ORDER BY {order},c.id LIMIT %s OFFSET %s""",
                (f'%{search}%', limit, offset))
            jobs = await cursor.fetchall()
    return json_safe(jobs)
