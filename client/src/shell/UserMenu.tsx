/**
 * The user menu (D9): identity, theme (Dark, Light, System; VL-001), motion (Follow system, Full,
 * Reduced; VL-016 as amended), the "Patterns on charts" toggle (off by default; T21-003 as amended
 * 2026-11-30), About, and with sign-in on Change password, Access tokens, Sign out and Sign out everywhere (#60).
 */
import { useRef, useState, type ComponentType } from 'react';
import { Button as AriaButton, MenuTrigger } from 'react-aria-components';
import { chunkLoader } from '../app/chunkLoader';
import { useApi, useSession } from '../app/providers';
import { leaveSignedOut } from '../app/sessionEnd';
import { useChunk } from '../app/useChunk';
import type { Role } from '../api/types';
import { t, type MessageId } from '../i18n/start';
import { Button } from '../kit/Button';
import { ModalDialog } from '../kit/Dialog';
import { Icon, type IconName } from '../kit/Icon';
import { LoadFailed } from '../kit/LoadFailed';
import { Menu, MenuItem, MenuSection } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import { useAnyUnsaved } from '../state/unsaved';
import { MOTION_PREFS, type MotionPref } from '../theme/motion';
import { THEME_PREFS, type ThemePref } from '../theme/theme';
import { useMotion } from '../theme/useMotion';
import { usePatternsPref } from '../theme/useChartPatterns';
import { useTheme } from '../theme/useTheme';
import { AboutDialog } from './AboutDialog';
import styles from './UserMenu.module.css';
import { cx } from '../kit/cx';

const ROLE_LABEL: Readonly<Record<Role, MessageId>> = {
  admin: 'role.admin',
  editor: 'role.editor',
  responder: 'role.responder',
  viewer: 'role.viewer',
};

const THEME: Readonly<Record<ThemePref, { label: MessageId; icon: IconName }>> = {
  dark: { label: 'theme.dark', icon: 'moon' },
  light: { label: 'theme.light', icon: 'sun' },
  system: { label: 'theme.system', icon: 'monitor' },
};

const MOTION: Readonly<Record<MotionPref, { label: MessageId; icon: IconName }>> = {
  system: { label: 'motion.system', icon: 'monitor' },
  full: { label: 'motion.full', icon: 'play' },
  reduced: { label: 'motion.reduced', icon: 'pause' },
};

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter((w) => w !== '')
    .slice(0, 2)
    .map((w) => w.slice(0, 1).toUpperCase())
    .join('');
}

/**
 * The avatar button's accessible name. It starts with the visible initials (WCAG 2.5.3, label in
 * name). If the name has no initials, it falls back to the menu's name.
 */
export function userMenuButtonLabel(name: string): string {
  const i = initials(name);
  return i === '' ? t('user.menu', { name }) : t('user.menuButton', { initials: i, name });
}

const passwordLoader = chunkLoader(() =>
  import('./ChangePasswordDialog').then((m) => m.ChangePasswordDialog),
);
const tokensLoader = chunkLoader(() =>
  import('./AccessTokensDialog').then((m) => m.AccessTokensDialog),
);
interface OwnDialog {
  readonly email: string;
  readonly onClose: () => void;
}

/** The dialog once its chunk is in; both are asked for as the menu opens. */
function Own({ tokens, ...p }: OwnDialog & { tokens: boolean }) {
  const chunk = useChunk<ComponentType<OwnDialog>>(tokens ? tokensLoader : passwordLoader);
  if (chunk.kind === 'ready') return <chunk.value {...p} />;
  const { onClose } = p;
  return (
    <ModalDialog
      title={t(tokens ? 'user.tokens' : 'user.changeTitle')}
      icon={tokens ? 'key' : 'lock'}
      isOpen
      busy={chunk.kind === 'loading'}
      onOpenChange={onClose}
    >
      {chunk.kind === 'failed' ? <LoadFailed load={chunk} /> : <p>{t('panel.loading')}</p>}
    </ModalDialog>
  );
}

export function UserMenu() {
  const session = useSession();
  const api = useApi();
  const { pref, setPref } = useTheme();
  const motion = useMotion();
  const patterns = usePatternsPref();
  const [about, setAbout] = useState(false);
  /** What failed, for Retry: `everywhere`. */
  const [signOutFailed, setSignOutFailed] = useState<boolean | null>(null);
  /** Which dialog of one's own account is open; true: the tokens. */
  const [own, setOwn] = useState<boolean | null>(null);
  /** Signing out would lose changes: asked first. The value is `everywhere`. */
  const [leaving, setLeaving] = useState<boolean | null>(null);
  const unsaved = useAnyUnsaved();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { user } = session;

  // Only a confirmed sign-out leaves the page. A failed one keeps everything as it was and shows a
  // recoverable alert with Retry.
  const signOut = (everywhere: boolean): void => {
    setLeaving(null);
    setSignOutFailed(null);
    api.signOut(everywhere).then(
      (whose) => {
        leaveSignedOut(whose === 'others');
      },
      () => {
        setSignOutFailed(everywhere);
      },
    );
  };
  const askSignOut = (everywhere: boolean) => (): void => {
    if (unsaved) setLeaving(everywhere);
    else signOut(everywhere);
  };
  // The menu item that opened a dialog is gone; the focus returns to the menu button.
  const refocus = (): void => {
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  return (
    <>
      <MenuTrigger
        onOpenChange={(open) => {
          if (open && session.canSignOut) {
            for (const l of [passwordLoader, tokensLoader]) l.load().catch(() => undefined);
          }
        }}
      >
        <AriaButton
          ref={triggerRef}
          aria-label={userMenuButtonLabel(user.name)}
          className={cx(styles['avatar'])}
        >
          <span aria-hidden="true">{initials(user.name)}</span>
        </AriaButton>
        <Popover placement="bottom end" wash>
          <div className={cx(styles['identity'])}>
            <p className={cx(styles['name'])}>{user.name}</p>
            <p className={cx(styles['email'])}>{user.email}</p>
            <p className={cx(styles['role'])}>{t(ROLE_LABEL[user.role])}</p>
          </div>
          {/* MenuTrigger labels this menu by the trigger (aria-labelledby), which overrides aria-label. */}
          <Menu aria-label={t('user.menu', { name: user.name })}>
            <MenuSection title={t('user.theme')} selectionMode="single" selectedKeys={[pref]}>
              {THEME_PREFS.map((p) => (
                <MenuItem
                  key={p}
                  id={p}
                  icon={<Icon name={THEME[p].icon} />}
                  onAction={() => {
                    setPref(p);
                  }}
                >
                  {t(THEME[p].label)}
                </MenuItem>
              ))}
            </MenuSection>
            <MenuSection
              title={t('user.motion')}
              selectionMode="single"
              selectedKeys={[`motion-${motion.pref}`]}
            >
              {MOTION_PREFS.map((p) => (
                <MenuItem
                  key={p}
                  id={`motion-${p}`}
                  icon={<Icon name={MOTION[p].icon} />}
                  onAction={() => {
                    motion.setPref(p);
                  }}
                >
                  {t(MOTION[p].label)}
                </MenuItem>
              ))}
            </MenuSection>
            <MenuSection
              title={t('user.charts')}
              selectionMode="multiple"
              selectedKeys={patterns.pref === 'on' ? ['patterns'] : []}
            >
              <MenuItem
                id="patterns"
                icon={<Icon name="chart-line" />}
                onAction={() => {
                  patterns.setPref(patterns.pref === 'on' ? 'off' : 'on');
                }}
              >
                {t('user.patterns')}
              </MenuItem>
            </MenuSection>
            <MenuSection>
              <MenuItem
                id="about"
                icon={<Icon name="info" />}
                onAction={() => {
                  setAbout(true);
                }}
              >
                {t('user.about')}
              </MenuItem>
            </MenuSection>
            {session.canSignOut && (
              <MenuSection aria-label={user.name}>
                <MenuItem
                  id="password"
                  icon={<Icon name="lock" />}
                  onAction={() => {
                    setOwn(false);
                  }}
                >
                  {t('user.changePassword')}
                </MenuItem>
                <MenuItem
                  id="tokens"
                  icon={<Icon name="key" />}
                  onAction={() => {
                    setOwn(true);
                  }}
                >
                  {`${t('user.tokens')}…`}
                </MenuItem>
                <MenuItem id="signOut" icon={<Icon name="log-out" />} onAction={askSignOut(false)}>
                  {t('user.signOut')}
                </MenuItem>
                <MenuItem
                  id="signOutEverywhere"
                  icon={<Icon name="log-out" />}
                  onAction={askSignOut(true)}
                >
                  {t('user.signOutEverywhere')}
                </MenuItem>
              </MenuSection>
            )}
          </Menu>
        </Popover>
      </MenuTrigger>
      {signOutFailed !== null && (
        <div role="alert" className={cx(styles['alert'])}>
          <p className={cx(styles['alertText'])}>{t('user.signOutFailed')}</p>
          <div className={cx(styles['alertActions'])}>
            <Button
              variant="ghost"
              onPress={() => {
                setSignOutFailed(null);
                triggerRef.current?.focus();
              }}
            >
              {t('user.signOutDismiss')}
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                signOut(signOutFailed);
              }}
              autoFocus
            >
              {t('error.retry')}
            </Button>
          </div>
        </div>
      )}
      <AboutDialog
        isOpen={about}
        serverVersion={session.server?.version ?? null}
        onOpenChange={(open) => {
          setAbout(open);
          if (!open) refocus();
        }}
      />
      {own !== null && (
        <Own
          tokens={own}
          email={user.email}
          onClose={() => {
            setOwn(null);
            refocus();
          }}
        />
      )}
      {leaving !== null && (
        <ModalDialog
          title={t('user.leaveTitle')}
          icon="log-out"
          isOpen
          onOpenChange={() => {
            setLeaving(null);
            refocus();
          }}
        >
          <p className={cx(styles['aboutLine'])}>{t('user.leaveUnsaved')}</p>
          <div className={cx(styles['alertActions'])}>
            <Button slot="close" autoFocus>
              {t('user.leaveStay')}
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                signOut(leaving);
              }}
            >
              {t(leaving ? 'user.signOutEverywhere' : 'user.signOut')}
            </Button>
          </div>
        </ModalDialog>
      )}
    </>
  );
}
