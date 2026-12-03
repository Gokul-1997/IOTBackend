/*
 * Maintenance tickets on several machines at once (3 Dec 2026, the user: "in
 * maintenance also I need to select multiple machines"), and a schedule's
 * ticket done making the next one ready at once.
 *
 * machine_ids raises the same ticket on each machine, in one transaction,
 * and answers with the list; machine_id (the alarm dialog, the mobile app)
 * stays one ticket, answered as before (ticket.service.test.js).
 */
jest.mock('../../src/db', () => require('../helpers/mockDb').mockDb);
jest.mock('../../src/maintenance/periodic-engine.service', () => ({ evaluateCompany: jest.fn(async () => ({ created: 1, advanced: 1 })) }));
const { mockDb, resetDb } = require('../helpers/mockDb');
const engine = require('../../src/maintenance/periodic-engine.service');
const svc = require('../../src/tickets/ticket.service');

const company_id = 4;
beforeEach(() => { resetDb(); engine.evaluateCompany.mockClear(); });

describe('one ticket per machine', () => {
  test('machine_ids: the same ticket on each machine, each with its history, one transaction — the answer lists them', async () => {
    mockDb.queueResponse(
      { rows: [], rowCount: 0 },                                                   // BEGIN
      { rows: [{ id: 21, machine_id: 5, status: 'ASSIGNED' }], rowCount: 1 }, { rows: [], rowCount: 1 },
      { rows: [{ id: 22, machine_id: 7, status: 'ASSIGNED' }], rowCount: 1 }, { rows: [], rowCount: 1 },
      { rows: [], rowCount: 0 }                                                    // COMMIT
    );
    const tickets = await svc.createTicket({ company_id, machine_ids: [5, 7, 5], title: 'Coolant change', priority: 'high',
      issue_type: 'inspection', assigned_to: 42, created_by: 9 });
    expect(tickets.map(t => t.id)).toEqual([21, 22]);
    const inserts = mockDb.calls().filter(c => /INSERT INTO maintenance_tickets/.test(c.text));
    expect(inserts.map(c => c.params[1])).toEqual([5, 7]);                         // duplicates once
    expect(inserts[0].params.slice(3, 9)).toEqual(['Coolant change', null, 'INSPECTION', 'HIGH', 'ASSIGNED', 42]);
    expect(mockDb.calls().filter(c => /ticket_status_history/.test(c.text)).map(c => c.params[0])).toEqual([21, 22]);
    expect(mockDb.calls().map(c => c.text).filter(t => /^(BEGIN|COMMIT)$/.test(t))).toEqual(['BEGIN', 'COMMIT']);
  });

  test('every machine is checked as the company’s before anything is written', async () => {
    await svc.createTicket({ company_id, machine_ids: [5, 7], title: 'x', created_by: 9 }).catch(() => {});
    expect(mockDb.ownershipChecks()[0].params).toEqual([company_id, [5, 7]]);
  });

  test('a machine outside the person’s plant: nothing is created', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, { rows: [{ id: 21 }], rowCount: 1 }, { rows: [], rowCount: 1 }, { rows: [], rowCount: 0 });
    await expect(svc.createTicket({ company_id, machine_ids: [5, 7], title: 'x', created_by: 9, plant_id: 3 }))
      .rejects.toMatchObject({ status: 404, message: 'Machine not found in your plant' });
    expect(mockDb.calls().at(-1).text).toBe('ROLLBACK');
  });

  test.each([
    [{ machine_ids: [], title: 'x' }, 'Choose at least one machine and enter a title'],
    [{ machine_ids: [5], title: '' }, 'Choose at least one machine and enter a title'],
    [{ machine_ids: [5, 7], alarm_id: 77, title: 'x' }, 'A ticket from an alarm is on that alarm\'s machine only'],
    [{ machine_ids: Array.from({ length: 101 }, (_, i) => i + 1), title: 'x' }, 'Choose at most 100 machines at once']
  ])('%j is refused before the database', async (body, message) => {
    await expect(svc.createTicket({ company_id, created_by: 9, ...body })).rejects.toMatchObject({ status: 400, message });
    expect(mockDb.connect).not.toHaveBeenCalled();
  });
});

describe('a schedule’s ticket done', () => {
  const current = over => ({ rows: [{ id: 30, status: 'IN_PROGRESS', schedule_id: 11, alarm_id: null, ...over }], rowCount: 1 });

  test('resolved or closed: the schedule’s next ticket is raised at once (that schedule only)', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, current(), { rows: [{ id: 30, status: 'RESOLVED' }], rowCount: 1 }, { rows: [] }, { rows: [] });
    await svc.updateTicketStatus(30, company_id, { status: 'RESOLVED', changed_by: 9 });
    expect(engine.evaluateCompany).toHaveBeenCalledWith(company_id, { createdBy: 9, scheduleId: 11 });
  });

  test('started, or a ticket of no schedule: nothing is raised', async () => {
    mockDb.queueResponse({ rows: [], rowCount: 0 }, current({ status: 'ASSIGNED' }), { rows: [{ id: 30 }], rowCount: 1 }, { rows: [] }, { rows: [] });
    await svc.updateTicketStatus(30, company_id, { status: 'IN_PROGRESS', changed_by: 9 });
    resetDb();
    mockDb.queueResponse({ rows: [], rowCount: 0 }, current({ schedule_id: null }), { rows: [{ id: 30 }], rowCount: 1 }, { rows: [] }, { rows: [] });
    await svc.updateTicketStatus(30, company_id, { status: 'CLOSED', changed_by: 9 });
    expect(engine.evaluateCompany).not.toHaveBeenCalled();
  });

  test('if raising the next one fails, the status change stands (the 15-minute tick raises it)', async () => {
    engine.evaluateCompany.mockRejectedValueOnce(new Error('engine down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockDb.queueResponse({ rows: [], rowCount: 0 }, current(), { rows: [{ id: 30, status: 'CLOSED' }], rowCount: 1 }, { rows: [] }, { rows: [] });
    await expect(svc.updateTicketStatus(30, company_id, { status: 'CLOSED', changed_by: 9 })).resolves.toMatchObject({ id: 30 });
    console.error.mockRestore();
  });
});
