INSERT INTO events (id, title, category, venue, starts_at, description, capacity)
SELECT id, title, category, venue, CURRENT_TIMESTAMP + days_ahead * INTERVAL '1 day', description, capacity
FROM (VALUES
  (1, 'Welcome to Campus', 'Community', 'Student Center', 7,
    'Meet student clubs, pick up a campus map, and get to know other students over coffee.', 40),
  (2, 'Build Your First Mobile App', 'Workshop', 'Innovation Lab', 12,
    'Bring a laptop for a hands-on introduction to building mobile apps with React Native.', 24),
  (3, 'Courtyard Open Mic', 'Arts', 'East Courtyard', 16,
    'Join an evening of acoustic music, spoken word, and student performances.', 32),
  (4, 'Student Career Fair', 'Career', 'Main Hall', 20,
    'Meet local employers, alumni mentors and campus career advisors.', 80),
  (5, 'Campus Fitness Morning', 'Sports', 'Athletic Field', 6,
    'Start the day with a friendly group workout led by student coaches.', 35),
  (6, 'Mindful Study Break', 'Wellness', 'Garden Pavilion', 9,
    'Take a guided breathing break and recharge before your next class.', 24),
  (7, 'Startup Pitch Night', 'Innovation', 'Auditorium', 15,
    'Watch student teams pitch practical ideas to a panel of local founders.', 60),
  (8, 'International Food Festival', 'Culture', 'Main Lawn', 18,
    'Taste dishes from student communities and enjoy live cultural performances.', 100),
  (9, 'Finals Study Group', 'Study', 'Central Library', 5,
    'Bring your notes and work through exam questions with classmates.', 18),
  (10, 'Photography Walk', 'Arts', 'North Gate', 11,
    'Explore campus architecture and practice composition with fellow students.', 20),
  (11, 'Tech for Good Hackathon', 'Workshop', 'Innovation Lab', 22,
    'Build a small prototype for a community challenge in a one-day team sprint.', 48),
  (12, 'Community Garden Day', 'Community', 'Campus Garden', 13,
    'Plant herbs, learn compost basics and meet the campus sustainability team.', 30)
) AS seed(id, title, category, venue, days_ahead, description, capacity)
WHERE NOT EXISTS (SELECT 1 FROM events WHERE id = seed.id);

UPDATE events SET duration_days=3 WHERE id IN (2,8)
 AND NOT EXISTS(SELECT 1 FROM schema_migrations WHERE version='multi-day-events-v1');
INSERT INTO schema_migrations(version) VALUES('multi-day-events-v1') ON CONFLICT DO NOTHING;


