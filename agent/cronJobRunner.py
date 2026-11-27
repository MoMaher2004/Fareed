import time
from tools.DB import DB, dict_row
from datetime import datetime, timezone, timedelta
from croniter import croniter
import os
from threading import Thread
import asyncio
from tools.Tool import Tool
import tools
import utils.result_expression as parser
from psycopg.types.json import Jsonb

tools_data = {
    "tools_pack": {
        "function": tools.Tool.tools_pack,
        "name": "tools_pack",
        "description": "Tool packages that Agent can use",
        "input_schema": [
            {
                "name": "pack_names",
                "type": "array",
                "required": True
            },
            {
                "name": "modelName",
                "type": "string",
                "required": True,
                "default": ""
            }
        ]
    },
    "time": {
        "function": tools.time,
        "name": "time",
        "description": "Get current local time",
        "input_schema": []
    },
}

async def save_next_run(run_id, decrease=True):
    if decrease:
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""UPDATE cron_jobs SET max_runs = max_runs - 1 WHERE id = %s""",
                    [run_id]
                )
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""SELECT * FROM cron_jobs WHERE id = %s""",
                [run_id]
            )
            automation = await cursor.fetchone()
    if automation["enabled"] and automation["max_runs"] >= 1:
        next_time = get_next_run_utc(automation["repeatation_expression"])
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""INSERT INTO job_runs (job_id, status, scheduled_window_start_at, scheduled_window_end_at)
                    VALUES (%s, 'idle', %s, %s)""",
                    [automation["id"], next_time, next_time + timedelta(minutes=automation["window_minutes"])]
                )

def get_next_run_utc(
    expression: str,
    base_time: datetime | None = None,
    second_at_beginning: bool = False
) -> datetime:
    if base_time is None:
        base_time = datetime.now(timezone.utc)

    if base_time.tzinfo is None or base_time.utcoffset() is None:
        raise ValueError('base_time must be timezone-aware')

    base_time = base_time.astimezone(timezone.utc)

    schedule = croniter(
        expression,
        base_time,
        second_at_beginning=second_at_beginning
    )

    return schedule.get_next(datetime).astimezone(timezone.utc)


async def apply_misfire_policy(job):
    if job["misfire_policy"] == "skip":
        pass
    elif job["misfire_policy"] == "maximize_priority":
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""UPDATE job_runs SET priority = 5 WHERE id = 'running'""",
                    []
                )

jobs_queue = {} # run_id: {data}

async def get_jobs():
    while True:
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""SELECT
                        j.id AS run_id,
                        j.job_id AS job_id,
                        j.scheduled_window_end_at AS scheduled_window_end_at,
                        c.priority AS priority,
                        c.workflow_config AS workflow_config,
                        c.misfire_policy AS misfire_policy,
                        c.window_minutes AS window_minutes,
                        c.repeatation_expression as repeatation_expression
                    FROM job_runs j
                    LEFT JOIN cron_jobs c
                    ON j.job_id = c.id
                    WHERE
                        j.status = 'idle'
                        AND j.scheduled_window_start_at <= NOW()
                        AND j.scheduled_window_end_at >= NOW()
                        AND c.enabled = true
                    ORDER BY c.priority DESC""",
                    []
                ) # modify sql later to get missed jobs according to misfire policy
                jobs = await cursor.fetchall()
                await cursor.execute(
                    f"""UPDATE job_runs SET status = 'queued' WHERE id = ANY(%s)""",
                    [[job["run_id"] for job in jobs]]
                )
        for job in jobs:
            jobs_queue[job["run_id"]] = job
        await asyncio.sleep(float(os.getenv("SCHEDULER_GAP_INTERVAL")))

async def planner(workflow_config):
    """
    task execution statuses: idle, running, condition_mismatch, dependency_mismatch, error
    """
    results = {}
    status = 'success'
    parser.results = results
    tasks = workflow_config['steps']
    for t in tasks:
        t['status'] = "idle"
    links = workflow_config['links']
    
    def calculate_task_dependency(task):
        dependencies = [link['source'] for link in links if (results.get(link['source']) == None or results.get(link['source'])['status'] != 'success') and link["target"] == task["id"]]
        task['dependencies'] = dependencies

    async def execute_task(task):
        try:
            tool_source = tools_data[task['tool']]
            arguments = tools_data[task['inputs']]
            cond = parser.evaluate_expression(tools_data[task['condition']])
            if not cond:
                return {"status": "condition_mismatch"}
            arguments = {k: parser.evaluate_expression(v) for k, v in arguments.items()}

            if hasattr(tool_source, 'invoke'):
                result = tool_source.invoke(input=arguments)

            elif function_name == 'tools_pack':
                result = tool_source(
                    arguments['pack_names']
                )

            else:
                result = tool_source(**arguments)

            if inspect.isawaitable(result):
                result = await result

            return {"result": result, "status": "success"}
        except Exception as e:
            status = 'error'
            return {"result": e, "status": "error"}

    for task in tasks:
        calculate_task_dependency(task)
    
    while True:
        tasks_2b_executed = [t for t in tasks if len(t['dependencies']) == 0 and t['id'] not in results.keys()]
        if len(tasks_2b_executed) == 0: break
        for t in tasks_2b_executed:
            results[t['id']] = await execute_task(t)
    
    return {"results": results, "status": status}

async def start_scheduler():
    while True:
        if len(jobs_queue) == 0:
            await asyncio.sleep(0.1)
            continue
        run_id, job = min(
            jobs_queue.items(),
            key=lambda item: (
                -item[1]["priority"],
                item[1]["scheduled_window_end_at"]
            )
        )

        del jobs_queue[run_id]
        # check not missed
        if datetime.now(timezone.utc) >= job["scheduled_window_end_at"]:
            if job["misfire_policy"] == "skip":
                async with DB.connection() as conn:
                    async with conn.cursor(row_factory=dict_row) as cursor:
                        await cursor.execute(
                            f"""UPDATE job_runs SET status = 'missed' WHERE id = %s""",
                            [job["run_id"]]
                        )
                await save_next_run(job["job_id"], False)
                continue
        # update db status
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""UPDATE job_runs SET status = 'running', started_at = NOW() WHERE id = %s""",
                    [job["run_id"]]
                )
        # run
        result = await planner(job["workflow_config"])
        # save result
        async with DB.connection() as conn:
            async with conn.cursor(row_factory=dict_row) as cursor:
                await cursor.execute(
                    f"""UPDATE job_runs SET status = %s, finished_at = NOW(), results = %s, workflow_config = %s WHERE id = %s""",
                    [result["status"], result["results"], job["workflow_config"], job["run_id"]]
                )
                await cursor.execute(
                    f"""UPDATE cron_jobs SET max_runs = max_runs - 1 WHERE id = %s""",
                    [job["job_id"]]
                )
        # save next run
        await save_next_run(job["job_id"], False)

async def init():
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""UPDATE job_runs SET status = 'error' WHERE status = 'running' RETURNING job_id""",
                []
            )
            errors = await cursor.fetchall()
            await cursor.execute(
                f"""UPDATE job_runs SET status = 'idle' WHERE status = 'queued' AND scheduled_window_end_at > NOW()""",
                []
            )
            await cursor.execute(
                f"""UPDATE job_runs SET status = 'missed' WHERE (status = 'queued' OR status = 'idle') AND scheduled_window_end_at <= NOW() RETURNING job_id""",
                []
            )
            misses = await cursor.fetchall()
    for e in errors:
        await save_next_run(e["job_id"], True)
    for miss in misses:
        await save_next_run(miss["job_id"], False)

    asyncio.create_task(get_jobs())
    asyncio.create_task(start_scheduler())

async def add_cron_job(
    name,
    description,
    enabled,
    priority,
    workflow_config,
    misfire_policy,
    repeatation_expression,
    window_minutes,
    max_runs
):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""INSERT INTO cron_jobs (name,
                    description,
                    enabled,
                    priority,
                    workflow_config,
                    misfire_policy,
                    repeatation_expression,
                    window_minutes,
                    max_runs
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
                [
                    name,
                    description,
                    enabled,
                    priority,
                    Jsonb(workflow_config),
                    misfire_policy,
                    repeatation_expression,
                    window_minutes,
                    max_runs
                ]
            )
            row = await cursor.fetchone()
            job_id = row["id"]
    await save_next_run(job_id, decrease=False)

async def get_job_runs(job_id, filter=[]):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""SELECT * FROM cron_jobs WHERE job_id = %s AND status = ANY(%s) ORDER BY finished_at DESC""",
                [job_id, filter]
            )
            runs = await cursor.fetchall()
    return runs

async def get_cron_job(id):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""SELECT * FROM cron_jobs WHERE id = %s""",
                [id]
            )
            job = await cursor.fetchone()
    job["runs"] = await get_jobs_runs(job["id"], filter=[])
    return job

def get_cron_job_form():
    return {
        "periorities": ["very low", 'low', "medium", "high", "very high"],
        "misfire_policies": ["skip"],
        "tools": [{"name": v["name"], "description": v["description"], "input_schema": v["input_schema"]} for v in tools_data.values()],
        "additional_tools": []
    }

async def update_cron_job(
    id,
    name,
    description,
    enabled,
    priority,
    workflow_config,
    misfire_policy,
    repeatation_expression,
    window_minutes,
    max_runs
):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""UPDATE cron_jobs SET name = %s, description = %s, enabled = %s, priority = %s, workflow_config = %s, misfire_policy = %s, repeatation_expression = %s, window_minutes = %s, max_runs = %s WHERE id = %s RETURNING *""",
                [
                    name,
                    description,
                    enabled,
                    priority,
                    workflow_config,
                    misfire_policy,
                    repeatation_expression,
                    window_minutes,
                    max_runs,
                    id
                ]
            )
            job = await cursor.fetchone()
    await save_next_run(job["id"], decrease=False)
    return job

async def delete_cron_job(id):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""DELETE FROM cron_job WHERE id = %s RETURNING id, name""",
                [id]
            )
            job = await cursor.fetchone()
    return job

async def cron_job_list(limit, offset, sort, search):
    async with DB.connection() as conn:
        async with conn.cursor(row_factory=dict_row) as cursor:
            await cursor.execute(
                f"""SELECT
                    c.id AS id,
                    c.name AS name,
                    c.enabled AS enabled,
                    c.priority AS priority,
                    j.scheduled_window_start_at AS starts_at,
                    j.status AS status
                    FROM cron_jobs c
                    LEFT JOIN LATERAL (
                        SELECT r.*
                        FROM job_runs AS r
                        WHERE r.job_id = c.id
                        ORDER BY
                            CASE
                            WHEN r.status = 'idle' THEN 0
                            ELSE 1
                            END ASC,

                            CASE
                            WHEN r.status = 'idle'
                            THEN r.scheduled_window_start_at
                            END ASC NULLS LAST,

                            r.id DESC NULLS LAST
                        LIMIT 1
                    ) AS j ON TRUE
                    WHERE name ILIKE %s
                    ORDER BY {sort}
                    LIMIT %s OFFSET %s""",
                [search, limit, offset]
            )
            jobs = await cursor.fetchall()
    return jobs