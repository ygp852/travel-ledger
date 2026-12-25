import { useEffect, useState } from 'react';
import { HomeCreatePage } from './pages/HomeCreatePage';
import { RoomPage } from './pages/RoomPage';

function extractRoomToken(pathname: string): string | null {
  const match = pathname.match(/^\/r\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = (nextPath: string) => {
    window.history.pushState({}, '', nextPath);
    setPathname(nextPath);
  };

  const token = extractRoomToken(pathname);
  if (token) {
    return <RoomPage key={token} token={token} onGoHome={() => navigate('/')} />;
  }
  return <HomeCreatePage onRoomCreated={(roomToken) => navigate(`/r/${roomToken}`)} />;
}
