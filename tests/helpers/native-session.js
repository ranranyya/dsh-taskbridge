// 0.2 ships Session.create. 0.3 separates the session store and its data.
import * as sessions from '@deepseek-ai/dsh-session';
export const SessionId = sessions.SessionId;
export const Session = sessions.Session ?? await modernSession();

async function modernSession() {
  const { Session: StoreSession } = await import('@deepseek-ai/dsh-session-store');
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data');
  const { Context } = await import('@deepseek-ai/cordis');
  const service = new SessionDataService(new Context());
  return {
    create(id, events, header) {
      const data = new ArraySessionData({ header, events, inheritedEventCount: 0 }, service);
      return StoreSession.fromData(data, { mode: 'create' });
    },
  };
}
