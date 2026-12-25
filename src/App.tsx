import { useEffect, useState } from 'react';
import { appPath, stripBasePath } from './lib/base';
import { HomeCreatePage } from './pages/HomeCreatePage';
import { RoomPage } from './pages/RoomPage';

function extractRoomToken(pathname: string): string | null {
  const localPath = stripBasePath(pathname);
  const match = localPath.match(/^\/r\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = (nextLocalPath: string, replace = false) => {
    const full = appPath(nextLocalPath);
    if (replace) {
      window.history.replaceState({}, '', full);
    } else {
      window.history.pushState({}, '', full);
    }
    setPathname(full);
  };

  const token = extractRoomToken(pathname);
  if (token) {
    return <RoomPage key={token} token={token} onGoHome={() => navigate('/', true)} />;
  }
  return (
    <HomeCreatePage
      onRoomCreated={(roomToken) => navigate(`/r/${roomToken}`)}
      onOpenRoom={(roomToken) => navigate(`/r/${roomToken}`)}
    />
  );
}
