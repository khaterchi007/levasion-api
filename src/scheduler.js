/**
 * Mini « cron » intégré à l'API : exécute des tâches tous les jours à heure fixe (heure locale du bar).
 * Pas de dépendance ni de crontab sur le serveur : la planification vit dans l'image Docker.
 *
 * Toutes les 30 s on regarde l'heure à Paris (changements d'heure été/hiver gérés par Intl) ;
 * une tâche s'exécute quand l'heure HH:MM correspond, au plus une fois par jour.
 * Si l'API est arrêtée pile à ce moment, la tâche est sautée jusqu'au lendemain (volontaire :
 * on ne veut pas qu'un redémarrage en plein service efface les commandes en cours).
 */

export function zonedClock(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * @param jobs [{ name, at: 'HH:MM', run: () => void }]
 * @returns stop()
 */
export function startDailyScheduler(jobs, { timeZone, log = console, now = () => new Date(), intervalMs = 30_000 }) {
  const lastRun = new Map();
  const tick = () => {
    const { day, time } = zonedClock(now(), timeZone);
    for (const job of jobs) {
      if (job.at !== time || lastRun.get(job.name) === day) continue;
      lastRun.set(job.name, day);
      try {
        job.run();
      } catch (err) {
        log.error({ err, job: job.name }, 'tâche planifiée en échec');
      }
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
