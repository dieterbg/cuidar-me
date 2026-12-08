import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import CommunityPage from '@/app/portal/community/page';
import type { CommunityTopic } from '@/lib/types';

const { getCommunityTopics } = vi.hoisted(() => ({ getCommunityTopics: vi.fn() }));

vi.mock('@/ai/actions-extended', () => ({ getCommunityTopics, createCommunityTopic: vi.fn() }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ user: { id: 'patient' } }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));

it('opens each discussion from its title and its comment count', async () => {
  const openedAt = '2026-12-01T12:00:00Z';
  const topics = ['Check-in semanal', 'Hábitos de sono'].map((title, index): CommunityTopic => ({
    id: `topic-${index}`,
    topicId: `topic-${index}`,
    authorId: 'patient',
    authorUsername: 'Pessoa fictícia',
    title: `[Geral] ${title}`,
    text: 'Conteúdo de teste.',
    timestamp: openedAt,
    lastActivityTimestamp: openedAt,
    commentCount: index,
    isPinned: false,
    reactions: [],
    comments: [],
  }));
  getCommunityTopics.mockResolvedValue(topics);
  render(<CommunityPage />);

  for (const [index, title] of ['Check-in semanal', 'Hábitos de sono'].entries()) {
    const destination = `/portal/community/topic-${index}`;
    expect(await screen.findByRole('link', { name: title })).toHaveAttribute('href', destination);
    expect(screen.getByRole('link', { name: `Abrir comentários de ${title}` }))
      .toHaveAttribute('href', destination);
  }
});
