import 'package:weather_care/features/home/widgets/hourly_value_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:weather_care/features/home/tabs/week_tab.dart';
import 'package:weather_care/features/home/widgets/week_presentation.dart';
import 'package:weather_care/models/precipitation.dart';
import 'package:weather_care/models/weather.dart';
import 'package:weather_care/theme/weather_theme.dart';
import 'package:weather_care/utils/korea_date.dart';

void main() {
  double dragOffset(WidgetTester tester) => tester
      .widget<FractionalTranslation>(
          find.byKey(const ValueKey('week-day-drag-position')))
      .translation
      .dx;

  testWidgets('누른 동안 카드는 손가락 거리를 따르고 짧게 놓으면 원위치로 돌아온다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    final card = find.byKey(const ValueKey('week-day-2026-09-10'));
    await tester.ensureVisible(card);
    final rect = tester.getRect(card);
    final start = Offset(rect.center.dx, rect.top + 40);
    final gesture = await tester.startGesture(start);
    await gesture.moveBy(const Offset(-40, 0));
    await tester.pump();
    expect(tester.getTopLeft(card).dx, closeTo(rect.left - 40, .01));
    expect(dragOffset(tester), closeTo(-40 / rect.width, .001));
    expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('week-selected-date')))
            .data,
        '9월 10일 (목)');
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    expect(
        tester.getRect(find.byKey(const ValueKey('week-day-2026-09-11'))).left -
            tester.getRect(card).right,
        closeTo(12, .01));
    await tester.pump(const Duration(milliseconds: 250));
    expect(tester.getTopLeft(card).dx, closeTo(rect.left - 40, .01));
    await gesture.up();
    await tester.pumpAndSettle();
    expect(card, findsOneWidget);
    expect(dragOffset(tester), 0);
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('충분히 끌어 놓으면 남은 거리만 이동하고 날짜를 한 번 바꾼다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    final card = find.byKey(const ValueKey('week-day-2026-09-10'));
    await tester.ensureVisible(card);
    final rect = tester.getRect(card);
    final gesture =
        await tester.startGesture(Offset(rect.center.dx, rect.top + 40));
    await gesture.moveBy(Offset(-rect.width * .4, 0));
    await tester.pump();
    expect(dragOffset(tester), closeTo(-.4, .001));
    await tester.pump(const Duration(milliseconds: 250));
    await gesture.up();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(dragOffset(tester), lessThan(-.4));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    expect(card, findsNothing);
    expect(dragOffset(tester), 0);
    expect(
        tester
            .widget<AnimatedSwitcher>(
                find.byKey(const ValueKey('week-day-transition')))
            .duration,
        Duration.zero);
    expect(tester.takeException(), isNull);
  });

  testWidgets('짧아도 빠른 플릭이면 넘기고 취소된 드래그는 복원한다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    var card = find.byKey(const ValueKey('week-day-2026-09-10'));
    await tester.ensureVisible(card);
    var rect = tester.getRect(card);
    await tester.flingFrom(
        Offset(rect.center.dx, rect.top + 40), const Offset(-100, 0), 900);
    await tester.pumpAndSettle();
    card = find.byKey(const ValueKey('week-day-2026-09-11'));
    expect(card, findsOneWidget);
    await tester.ensureVisible(card);
    rect = tester.getRect(card);
    final gesture =
        await tester.startGesture(Offset(rect.center.dx, rect.top + 40));
    await gesture.moveBy(Offset(rect.width * .4, 0));
    await tester.pump();
    expect(dragOffset(tester), greaterThan(0));
    await gesture.cancel();
    await tester.pumpAndSettle();
    expect(card, findsOneWidget);
    expect(dragOffset(tester), 0);
    expect(tester.takeException(), isNull);
  });

  testWidgets('첫날과 마지막 날 바깥은 저항을 주고 놓으면 돌아온다', (tester) async {
    await _pump(tester, [
      _day('2026-09-10'),
      _day('2026-09-16'),
    ]);
    for (final last in [false, true]) {
      if (last) await _moveDays(tester, 6);
      final date = last ? '2026-09-16' : '2026-09-10';
      final card = find.byKey(ValueKey('week-day-$date'));
      await tester.ensureVisible(card);
      final rect = tester.getRect(card);
      final distance = last ? -100.0 : 100.0;
      final gesture =
          await tester.startGesture(Offset(rect.center.dx, rect.top + 40));
      await gesture.moveBy(Offset(distance, 0));
      await tester.pump();
      expect(dragOffset(tester), closeTo(distance / rect.width * .18, .001));
      await gesture.up();
      await tester.pumpAndSettle();
      expect(card, findsOneWidget);
      expect(dragOffset(tester), 0);
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('드래그 중 달력으로 날짜를 바꾸면 이전 손동작을 정리한다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    final card = find.byKey(const ValueKey('week-day-2026-09-10'));
    await tester.ensureVisible(card);
    final rect = tester.getRect(card);
    final gesture =
        await tester.startGesture(Offset(rect.center.dx, rect.top + 40));
    await gesture.moveBy(Offset(-rect.width * .4, 0));
    await tester.pump();
    tester
        .widget<GestureDetector>(
            find.byKey(const ValueKey('week-calendar-2026-09-11')))
        .onTap!();
    await tester.pumpAndSettle();
    await gesture.up();
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    expect(dragOffset(tester), 0);
    expect(tester.takeException(), isNull);
  });

  testWidgets('날짜 전환은 방향대로 카드가 들어오고 이전 카드는 입력에서 제외한다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    Finder card(String date) => find.byKey(ValueKey('week-day-$date'));
    double offset(String date) => tester
        .widget<SlideTransition>(find
            .ancestor(of: card(date), matching: find.byType(SlideTransition))
            .first)
        .position
        .value
        .dx;
    Future<void> transition(String arrow) async {
      final button = find.byKey(ValueKey(arrow));
      await tester.ensureVisible(button);
      await tester.tap(button);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
    }

    await transition('week-next-day');
    expect(offset('2026-09-11'), inExclusiveRange(0, 1));
    expect(offset('2026-09-10'), inExclusiveRange(-1, 0));
    expect(
        tester.getRect(card('2026-09-11')).left -
            tester.getRect(card('2026-09-10')).right,
        closeTo(12, .01));
    expect(
        tester
            .widget<IgnorePointer>(find
                .ancestor(
                  of: card('2026-09-10'),
                  matching: find.byType(IgnorePointer),
                )
                .first)
            .ignoring,
        isTrue);
    expect(
        tester
            .widget<ExcludeSemantics>(find
                .ancestor(
                  of: card('2026-09-10'),
                  matching: find.byType(ExcludeSemantics),
                )
                .first)
            .excluding,
        isTrue);
    await tester.pumpAndSettle();
    expect(card('2026-09-10'), findsNothing);
    expect(offset('2026-09-11'), 0);
    await transition('week-previous-day');
    expect(offset('2026-09-10'), inExclusiveRange(-1, 0));
    expect(offset('2026-09-11'), inExclusiveRange(0, 1));
    expect(
        tester.getRect(card('2026-09-11')).left -
            tester.getRect(card('2026-09-10')).right,
        closeTo(12, .01));
    await tester.pumpAndSettle();
    expect(card('2026-09-11'), findsNothing);
    expect(offset('2026-09-10'), 0);
    expect(tester.takeException(), isNull);
  });

  testWidgets('높이가 다른 카드와 빠른 날짜 재선택도 마지막 날짜 한 장으로 정리한다', (tester) async {
    await _pump(tester, [
      _day('2026-09-10')
    ], timelineHourly: [
      for (var hour = 8; hour < 24; hour++) _hourly('2026-09-10', '$hour'),
    ]);
    for (final date in ['2026-09-11', '2026-09-12', '2026-09-10']) {
      final item = find.byKey(ValueKey('week-calendar-$date'));
      await tester.ensureVisible(item);
      await tester.tap(item);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 40));
      expect(tester.takeException(), isNull);
    }
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-unavailable-2026-09-11')),
        findsNothing);
    expect(find.byKey(const ValueKey('week-unavailable-2026-09-12')),
        findsNothing);
    final switcher = find.byKey(const ValueKey('week-day-transition'));
    expect(
        find.descendant(of: switcher, matching: find.byType(SlideTransition)),
        findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('애니메이션 줄이기 설정이면 날짜 카드를 즉시 교체한다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')],
        disableAnimations: true);
    final button = find.byKey(const ValueKey('week-next-day'));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pump();
    await tester.pump();
    expect(
        tester
            .widget<AnimatedSwitcher>(
                find.byKey(const ValueKey('week-day-transition')))
            .duration,
        Duration.zero);
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsNothing);
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    final card = find.byKey(const ValueKey('week-day-2026-09-11'));
    await tester.ensureVisible(card);
    final rect = tester.getRect(card);
    final gesture =
        await tester.startGesture(Offset(rect.center.dx, rect.top + 40));
    await gesture.moveBy(Offset(rect.width * .4, 0));
    await tester.pump();
    expect(dragOffset(tester), closeTo(.4, .001));
    await gesture.up();
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsOneWidget);
    expect(dragOffset(tester), 0);
    expect(tester.takeException(), isNull);
  });

  for (final scale in [1.0, 2.0]) {
    for (final available in [true, false]) {
      testWidgets('가로 영역 가장자리와 하단 여백의 제스처를 분리한다: 배율 $scale 예보 $available',
          (tester) async {
        await tester.binding.setSurfaceSize(const Size(384, 1000));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        await _pump(
            tester,
            [
              if (available) _day('2026-09-11'),
            ],
            textScale: scale,
            hourly: [
              for (var hour = 8; hour < 24; hour++)
                HourlyWeatherItem.fromJson({
                  'forecastDate': '2026-09-11',
                  'forecastAt':
                      '2026-09-${hour == 23 ? '12' : '11'}T${((hour + 1) % 24).toString().padLeft(2, '0')}:00:00+09:00',
                  'time': '$hour',
                  'temperature': 20,
                  'apparentTemperature': 19,
                  'humidity': 60,
                  'uvIndex': 5,
                  'windSpeed': 2,
                  'skyCondition': '맑음',
                  'snowfallAmount': 0,
                  'precipitationProbability': 30,
                  'precipitationAmount': 1,
                  'precipitationPeriod': {
                    'start':
                        '2026-09-11T${hour.toString().padLeft(2, '0')}:00:00+09:00',
                    'end':
                        '2026-09-${hour == 23 ? '12' : '11'}T${((hour + 1) % 24).toString().padLeft(2, '0')}:00:00+09:00',
                  },
                }),
            ]);
        await _moveDays(tester, 1);
        const prefix = 'week-2026-09-11';
        final card = find.byKey(ValueKey(
            available ? 'week-day-2026-09-11' : 'week-unavailable-2026-09-11'));
        final filters = find.byKey(const ValueKey('$prefix-hourly-filters'));
        final graph =
            find.byKey(const ValueKey('$prefix-hourly-graph-swipe-area'));
        final timeline = find.byKey(const ValueKey('$prefix-hourly-timeline'));
        final vertical = tester
            .state<ScrollableState>(find
                .descendant(
                  of: find.byKey(const ValueKey('week-tab')),
                  matching: find.byType(Scrollable),
                )
                .first)
            .position;
        Future<void> bottom() async {
          vertical.jumpTo(vertical.maxScrollExtent);
          await tester.pumpAndSettle();
        }

        void sameDay() => expect(card, findsOneWidget);
        ScrollPosition timelinePosition() =>
            tester.widget<SingleChildScrollView>(timeline).controller!.position;
        await bottom();
        final cardRect = tester.getRect(card);
        final filterRect = tester.getRect(filters);
        final graphRect = tester.getRect(graph);
        // 카드의 1px 테두리 안쪽 끝까지 필터 영역을 채운다.
        expect(filterRect.left, cardRect.left + 1);
        expect(filterRect.right, cardRect.right - 1);
        expect(graphRect.left - cardRect.left, 9);
        expect(cardRect.right - graphRect.right, 9);
        expect(graphRect.bottom, lessThan(cardRect.bottom));
        final filterPosition = tester
            .state<ScrollableState>(find.descendant(
              of: filters,
              matching: find.byType(Scrollable),
            ))
            .position;
        for (final left in [true, false]) {
          filterPosition.jumpTo(filterPosition.maxScrollExtent / 2);
          final before = filterPosition.pixels;
          await tester.dragFrom(
              Offset(left ? filterRect.left + 1 : filterRect.right - 1,
                  filterRect.center.dy),
              Offset(left ? 100 : -100, 0));
          await tester.pumpAndSettle();
          sameDay();
          if (filterPosition.maxScrollExtent > 0) {
            expect(filterPosition.pixels,
                left ? lessThan(before) : greaterThan(before));
          }
        }
        // 고정 세로축, 시간 라벨, 그래프 본문에서 같은 타임라인을 이동한다.
        for (final start in [
          Offset(graphRect.left + 1, graphRect.top + 40),
          Offset(graphRect.center.dx, graphRect.bottom - 1),
          graphRect.center,
        ]) {
          timelinePosition().jumpTo(200);
          await tester.dragFrom(start, const Offset(100, 0));
          await tester.pumpAndSettle();
          sameDay();
          expect(timelinePosition().pixels, lessThan(200));
        }
        // 스크롤 양끝에서도 날짜 전환으로 넘겨주지 않는다.
        for (final atEnd in [false, true]) {
          final position = timelinePosition();
          position.jumpTo(atEnd ? position.maxScrollExtent : 0);
          await tester.dragFrom(Offset(graphRect.left + 1, graphRect.top + 40),
              Offset(atEnd ? -100 : 100, 0));
          await tester.pumpAndSettle();
          sameDay();
        }
        filterPosition.jumpTo(0);
        await tester.ensureVisible(
            find.byKey(const ValueKey('$prefix-hourly-filter-precipitation')));
        await tester.tap(
            find.byKey(const ValueKey('$prefix-hourly-filter-precipitation')));
        await tester.pumpAndSettle();
        await bottom();
        final rainRect = tester.getRect(graph);
        // 강수 그래프의 오른쪽 확률축에서도 본문이 함께 이동한다.
        for (final x in [rainRect.left + 1, rainRect.right - 1]) {
          timelinePosition().jumpTo(200);
          await tester.dragFrom(
              Offset(x, rainRect.top + 40), const Offset(100, 0));
          await tester.pumpAndSettle();
          sameDay();
          expect(timelinePosition().pixels, lessThan(200));
        }
        // 세로 스크롤은 가로 영역 위에서도 동작한다.
        final beforeVertical = vertical.pixels;
        await tester.dragFrom(rainRect.center, const Offset(0, 120));
        await tester.pumpAndSettle();
        expect(vertical.pixels, lessThan(beforeVertical));
        sameDay();
        await bottom();
        final padding = tester.getRect(card);
        await tester.dragFrom(Offset(padding.center.dx, padding.bottom - 8),
            const Offset(-120, 0));
        await tester.pumpAndSettle();
        expect(
            tester
                .widget<Text>(find.byKey(const ValueKey('week-selected-date')))
                .data,
            '9월 12일 (토)');
        expect(tester.takeException(), isNull);
      });
    }
  }

  testWidgets('시간 자료가 한 건이어도 그래프 스와이프가 날짜를 바꾸지 않는다', (tester) async {
    await _pump(tester, [_day('2026-09-11')],
        hourly: [_hourly('2026-09-11', '10')]);
    await _moveDays(tester, 1);
    final graph =
        find.byKey(const ValueKey('week-2026-09-11-hourly-graph-swipe-area'));
    await tester.ensureVisible(graph);
    for (final direction in [-100.0, 100.0]) {
      await tester.dragFrom(tester.getCenter(graph), Offset(direction, 0));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('Week에는 현재 관측 가시거리를 표시하지 않는다', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: WeekTab(
            weekly: const WeeklyWeatherResponse(days: []),
            serverFeaturesAvailable: true,
            onRefresh: () async {},
            now: () => DateTime.utc(2026, 9, 21),
          ),
        ),
      ),
    );

    expect(find.textContaining('가시거리'), findsNothing);
    expect(
        find.byKey(const ValueKey('visibility-forecast-limit')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  test('API의 달력 날짜와 기존 요일을 독립적으로 보존한다', () {
    final weekly = WeeklyWeatherResponse.fromJson({
      'days': [
        {'date': '목', 'forecastDate': '2026-09-10'},
        {'date': '금'},
      ],
    });
    expect(weekly.days.first.date, '목');
    expect(weekly.days.first.forecastDate, '2026-09-10');
    expect(weekly.days.last.forecastDate, isNull);
  });

  testWidgets('새 예보 목록을 사용하면서 이전 days도 보존한다', (tester) async {
    final weekly = WeeklyWeatherResponse.fromJson({
      'days': [
        {'forecastDate': '2026-09-10', 'min': -99},
      ],
      'upcomingDays': [
        {'forecastDate': '2026-09-10', 'min': 18},
        {'forecastDate': '2026-09-16', 'min': 15},
      ],
    });
    expect(weekly.days.single.min, -99);
    expect(weekly.upcomingDays!.last.forecastDate, '2026-09-16');
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: WeekTab(
          weekly: weekly,
          serverFeaturesAvailable: true,
          onRefresh: () async {},
          now: () => DateTime.parse('2026-09-10T01:00:00Z'),
        ),
      ),
    ));
    expect(find.text('18℃'), findsWidgets);
    expect(find.textContaining('-99'), findsNothing);
    await _moveDays(tester, 6);
    expect(find.byKey(const ValueKey('week-day-2026-09-16')), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  test('새 목록이 없거나 잘못된 이전 응답과 명시적 빈 목록을 구분한다', () {
    for (final value in [null, 'invalid']) {
      expect(
          WeeklyWeatherResponse.fromJson({
            'days': [
              {'forecastDate': '2026-09-10'}
            ],
            'upcomingDays': value,
          }).upcomingDays,
          isNull);
    }
    expect(
        WeeklyWeatherResponse.fromJson({
          'days': [
            {'forecastDate': '2026-09-10'}
          ],
          'upcomingDays': [],
        }).upcomingDays,
        isEmpty);
  });

  testWidgets('기기 날짜가 하루 느려도 주간 응답의 오늘을 선택한다', (tester) async {
    final receivedAt = DateTime.parse('2026-10-01T10:00:00Z');
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: WeekTab(
          weekly: WeeklyWeatherResponse(
            days: [_day('2026-10-01'), _day('2026-10-02')],
            generatedAt: '2026-10-02T02:00:00Z',
            receivedAt: receivedAt,
          ),
          serverFeaturesAvailable: true,
          onRefresh: () async {},
          now: () => receivedAt,
        ),
      ),
    ));
    expect(find.byKey(const ValueKey('week-today-2026-10-02')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-past-2026-10-01')), findsNothing);
    await _moveDays(tester, -1);
    expect(find.byKey(const ValueKey('week-past-2026-10-01')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  test('잘못된 날짜·요일·시각을 날짜로 추정하거나 보정하지 않는다', () {
    for (final value in [
      null,
      '',
      '금',
      '2026-02-30',
      '2026-13-01',
      '2026-09-10T00:00:00Z',
      '20260910'
    ]) {
      expect(parseForecastDate(value), isNull, reason: '$value');
      expect(weekDayLabel(_day(value)), '날짜 확인 어려움');
    }
    expect(weekDayLabel(_day('2028-02-29')), '2월 29일 (화)');
  });

  test('실제 날짜 범위와 제공 일수만 표시한다', () {
    expect(weekPeriodLabel([_day('2026-09-10'), _day('2026-09-11')]),
        '9월 10일~9월 11일 · 2일 예보');
    expect(weekPeriodLabel([_day('2026-09-11')]), '9월 11일 · 1일 예보');
    expect(weekPeriodLabel([_day('2026-12-31'), _day('2027-01-01')]),
        '2026년 12월 31일~2027년 1월 1일 · 2일 예보');
  });

  test('중간 결측·중복·순서 뒤바뀜·날짜 누락을 임의의 연속 예보로 만들지 않는다', () {
    expect(
        weekPeriodLabel([
          _day('2026-10-02'),
          _day('2026-09-30'),
          _day('2026-09-30'),
          _day(null),
        ]),
        '9월 30일~10월 2일 · 기간 내 2일 자료 · 날짜 미확인 1개');
    expect(weekPeriodLabel([_day(null)]), '날짜 정보가 없어 예보 기간을 확인하기 어려워요');
  });

  test('한국 날짜 기준 오늘부터 6일 뒤까지 7일을 표시한다', () {
    final days = upcomingCalendarWeek(
      [
        _day('2026-09-10'),
        _day('2026-09-12'),
        _day('2026-09-13'),
      ],
      DateTime.parse('2026-09-10T01:00:00Z'),
    );

    expect(days.map((day) => calendarDayLabel(day.date)), [
      '9월 10일 (목)',
      '9월 11일 (금)',
      '9월 12일 (토)',
      '9월 13일 (일)',
      '9월 14일 (월)',
      '9월 15일 (화)',
      '9월 16일 (수)',
    ]);
    expect(days.map((day) => day.forecast != null), [
      true,
      false,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(calendarWeekPeriodLabel(days), '9월 10일~9월 16일');
  });

  test('주말·월말·연말·윤년에도 오늘부터 연속 7일을 유지한다', () {
    for (final (today, end) in [
      ('2026-09-12', '2026-09-18'),
      ('2026-09-13', '2026-09-19'),
      ('2026-09-30', '2026-10-06'),
      ('2026-12-31', '2027-01-06'),
      ('2028-02-27', '2028-03-04'),
    ]) {
      final days =
          upcomingCalendarWeek([], DateTime.parse('${today}T01:00:00Z'));
      expect(days.length, 7);
      expect(days.first.date, parseForecastDate(today));
      expect(days.last.date, parseForecastDate(end));
      expect(days.map((day) => day.date).toSet().length, 7);
    }
    expect(
        calendarWeekPeriodLabel(upcomingCalendarWeek(
          [],
          DateTime.parse('2026-12-31T01:00:00Z'),
        )),
        '2026년 12월 31일~2027년 1월 6일');
  });

  test('중복 날짜는 임의로 고르지 않고 7일 범위 밖의 예보는 제외한다', () {
    final days = upcomingCalendarWeek([
      _day('2026-09-09'),
      _day('2026-09-10'),
      _day('2026-09-10'),
      _day('2026-09-16'),
      _day('2026-09-17'),
    ], DateTime.parse('2026-09-10T01:00:00Z'));
    expect(days.first.forecast, isNull);
    expect(days.last.forecast!.forecastDate, '2026-09-16');
    expect(days.where((day) => day.forecast != null).length, 1);
  });

  testWidgets('첫 예보가 내일이어도 오늘부터 7일 자리를 유지한다', (tester) async {
    await _pump(tester, [_day('2026-09-11')]);
    expect(find.text('일주일 예보'), findsOneWidget);
    expect(find.byKey(const ValueKey('week-today-2026-09-10')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-precipitation-2026-09-10')),
        findsOneWidget);
    expect(
        find.byKey(const ValueKey('week-snowfall-2026-09-10')), findsOneWidget);
    await _moveDays(tester, 1);
    expect(find.text('9월 11일 (금)'), findsOneWidget);
    expect(find.byKey(const ValueKey('week-today-2026-09-10')), findsNothing);
    expect(find.textContaining('이번주'), findsNothing);
  });

  testWidgets('지난 자료는 카드와 주간 요약에서 제외한다', (tester) async {
    await _pump(tester, [
      WeeklyForecastItem.fromJson({
        'forecastDate': '2026-09-09',
        'forecastSource': 'KMA_OBSERVATION',
        'weatherLabel': '눈',
        'min': -50,
        'max': 50,
        'snowfallAmount': 9,
        'recommendations': [],
      }),
      _day('2026-09-10'),
      _day('2026-09-11'),
    ], hourly: [
      _hourly('2026-09-09', '10')
    ]);
    await _moveDays(tester, -1);
    expect(find.byKey(const ValueKey('week-today-2026-09-10')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-day-2026-09-09')), findsNothing);
    expect(find.textContaining('최심신적설'), findsNothing);
    expect(find.text('시간별 예보'), findsNothing);
    expect(find.textContaining('-50'), findsNothing);
    expect(find.textContaining('50℃'), findsNothing);
    final badge = find.byKey(const ValueKey('week-today-2026-09-10'));
    final card = find.byKey(const ValueKey('week-day-2026-09-10'));
    expect(tester.getRect(badge).right,
        closeTo(tester.getRect(card).right - 17, 1.1));
  });

  testWidgets('날짜 없는 기존 서버 자료는 주간 슬롯에 임의로 끼워 넣지 않는다', (tester) async {
    await _pump(tester, [_day(null)]);
    expect(find.byKey(const ValueKey('week-today-2026-09-10')), findsOneWidget);
    await _moveDays(tester, -4);
    expect(find.text('9월 10일 (목)'), findsOneWidget);
    expect(find.text('지금 날씨 자료를 받지 못했어요.'), findsOneWidget);
    await _moveDays(tester, 6);
    expect(find.text('9월 16일 (수)'), findsOneWidget);
    expect(find.text('날짜 확인 어려움'), findsNothing);
  });

  testWidgets('빈 목록도 오늘부터 7일 자리를 유지하고 정상 날씨를 만들지 않는다', (tester) async {
    await _pump(tester, []);
    expect(find.text('9월 10일~9월 16일'), findsOneWidget);
    await _moveDays(tester, -4);
    expect(find.text('9월 10일 (목)'), findsOneWidget);
    await _moveDays(tester, 6);
    expect(find.text('9월 16일 (수)'), findsOneWidget);
    expect(find.text('주간 날씨 요약'), findsNothing);
    expect(find.text('0일'), findsNothing);
    expect(find.text('준비물 없음'), findsNothing);
  });

  testWidgets('중기예보까지 실패한 미래 날짜를 구분해 안내한다', (tester) async {
    await _pump(
      tester,
      [],
      now: () => DateTime.parse('2026-09-15T03:00:00Z'),
    );

    await _moveDays(tester, 4);
    expect(find.text('9월 19일 (토)'), findsOneWidget);
    expect(
      find.text('단기·중기예보를 모두 받지 못해 표시할 자료가 없어요.'),
      findsOneWidget,
    );
  });

  testWidgets('중기는 눈 예보의 강수확률만 표시하고 설명을 연다', (tester) async {
    final day = WeeklyForecastItem.fromJson({
      'forecastDate': '2026-09-10',
      'weatherLabel': '비/눈',
      'forecastSource': 'KMA_MID_TERM',
      'min': -1,
      'max': 2,
      'snowProbability': 70.25,
      'snowProbabilitySource': 'KMA_PRECIPITATION_FORECAST',
      'snowfallAmount': 17,
      'recommendations': [],
    });
    await _pump(tester, [day]);
    expect(find.textContaining('강설확률 최고 70.3%'), findsOneWidget);
    final label = tester.widget<Text>(find.text('강설확률 최고 70.3%\n예상 강설량 자료 없음'));
    final spans = (label.textSpan! as TextSpan).children!;
    expect((spans[0] as TextSpan).text, '강설확률 ');
    expect(spans[0].style?.fontWeight, isNull);
    expect((spans[1] as TextSpan).text, '최고 70.3%');
    expect(spans[1].style?.fontWeight, FontWeight.w700);
    final info = tester.widget<IconButton>(find.byWidgetPredicate(
        (widget) => widget is IconButton && widget.tooltip == '강설확률 설명'));
    expect(info.style?.backgroundColor?.resolve({}), Colors.transparent);
    final snowRow =
        tester.getRect(find.byKey(const ValueKey('week-snowfall-2026-09-10')));
    final infoIcon = tester.getRect(find.descendant(
      of: find.byTooltip('강설확률 설명'),
      matching: find.byIcon(Icons.info_outline_rounded),
    ));
    expect(snowRow.right - infoIcon.right, closeTo(10.5, 0.1));
    expect(find.textContaining('예상 신적설'), findsNothing);
    await tester.ensureVisible(find.byTooltip('강설확률 설명'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('강설확률 설명'));
    await tester.pumpAndSettle();
    expect(find.textContaining('비가 내릴 가능성도 포함'), findsOneWidget);
  });

  test('출처가 없는 기존 강설확률과 범위 밖 숫자는 사용하지 않는다', () {
    for (final value in [-1, 101]) {
      expect(
          WeeklyForecastItem.fromJson({
            'snowProbability': value,
            'snowProbabilitySource': 'KMA_PRECIPITATION_FORECAST',
          }).snowProbability,
          isNull);
    }
    expect(WeeklyForecastItem.fromJson({'snowProbability': 70}).snowProbability,
        isNull);
    expect(
        WeeklyForecastItem.fromJson({
          'snowProbability': 0,
          'snowProbabilitySource': 'KMA_PRECIPITATION_FORECAST',
        }).snowProbability,
        0);
  });

  testWidgets('중기예보는 기존 캐시의 신적설량도 표시하지 않는다', (tester) async {
    final day = WeeklyForecastItem.fromJson({
      'forecastDate': '2026-09-10',
      'weatherLabel': '눈',
      'forecastSource': 'KMA_MID_TERM',
      'min': -2,
      'max': 1,
      'snowfallAmount': 17,
      'recommendations': [],
    });
    expect(day.snowfallAmount, isNull);
    await _pump(tester, [day]);
    expect(find.text('중기예보'), findsOneWidget);
    expect(find.text('강설확률 자료 없음\n예상 강설량 자료 없음'), findsOneWidget);
    expect(find.textContaining('예상 신적설'), findsNothing);
    expect(find.textContaining('17cm'), findsNothing);
  });

  testWidgets('광고는 상단 요약과 한 장의 날짜 카드 사이에 표시한다', (tester) async {
    await _pump(
      tester,
      [_day('2026-09-10')],
      advertisement: const SizedBox(
        key: ValueKey('test-week-advertisement'),
        height: 50,
      ),
    );

    final summary = tester.getTopLeft(find.text('주간 날씨 요약')).dy;
    final advertisement = tester
        .getTopLeft(find.byKey(const ValueKey('test-week-advertisement')))
        .dy;
    final day =
        tester.getTopLeft(find.byKey(const ValueKey('week-day-2026-09-10'))).dy;
    final heading = find.byKey(const ValueKey('week-selected-date'));
    final calendar =
        tester.getRect(find.byKey(const ValueKey('week-calendar')));
    expect(advertisement, greaterThan(summary));
    expect(advertisement, lessThan(day));
    expect(calendar.top - (advertisement + 50), closeTo(32, 1));
    final dateNavigation =
        tester.getRect(find.byKey(const ValueKey('week-previous-day')));
    expect(dateNavigation.top - calendar.bottom, closeTo(36, 1));
    expect(find.text('5 / 7'), findsNothing);
    expect(tester.widget<Text>(heading).data, '9월 10일 (목)');
    expect(tester.getTopLeft(heading).dy, greaterThan(advertisement));
    expect(tester.getTopLeft(heading).dy, lessThan(day));
    expect(
      tester.getRect(heading).center.dx,
      closeTo(
          tester
              .getRect(find.byKey(const ValueKey('week-day-2026-09-10')))
              .center
              .dx,
          1),
    );
    expect(
        find.descendant(
          of: find.byKey(const ValueKey('week-day-2026-09-10')),
          matching: find.text('9월 10일 (목)'),
        ),
        findsNothing);
  });

  testWidgets('달력 선택·좌우 이동·오늘 버튼은 같은 날짜 카드와 원형 표시를 갱신한다', (tester) async {
    await _pump(tester, [
      for (var day = 10; day <= 16; day++) _day('2026-09-$day'),
    ]);
    BoxDecoration circle(String date) => tester
        .widget<Container>(find.byKey(ValueKey('week-calendar-circle-$date')))
        .decoration! as BoxDecoration;

    expect(circle('2026-09-10').shape, BoxShape.circle);
    expect(circle('2026-09-10').color, isNotNull);
    expect(circle('2026-09-10').border, isNotNull);
    expect(circle('2026-09-11').color, isNull);

    final sunday = find.byKey(const ValueKey('week-calendar-2026-09-13'));
    await tester.ensureVisible(sunday);
    await tester.tap(sunday);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-13')), findsOneWidget);
    expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('week-selected-date')))
            .data,
        '9월 13일 (일)');
    expect(circle('2026-09-13').border, isNotNull);
    expect(circle('2026-09-10').color, isNotNull);
    expect(circle('2026-09-10').border, isNull);

    await _moveDays(tester, 1);
    expect(circle('2026-09-14').border, isNotNull);
    expect(circle('2026-09-13').color, isNull);
    await tester
        .ensureVisible(find.byKey(const ValueKey('week-day-swipe-area')));
    await tester.drag(find.byKey(const ValueKey('week-day-swipe-area')),
        const Offset(-180, 0));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-15')), findsOneWidget);
    expect(circle('2026-09-15').border, isNotNull);

    final today = find.byKey(const ValueKey('week-go-today'));
    await tester.ensureVisible(today);
    await tester.tap(today);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsOneWidget);
    expect(circle('2026-09-10').border, isNotNull);
    expect(circle('2026-09-15').color, isNull);
  });

  testWidgets('달력 숫자와 하단 날짜에 일요일 빨강·토요일 primary·평일 검정을 적용한다', (tester) async {
    await _pump(tester, []);
    Color? numberColor(String date) => tester
        .widget<Text>(find.byKey(ValueKey('week-calendar-number-$date')))
        .style
        ?.color;
    expect(numberColor('2026-09-12'), WeatherCareTheme.primary);
    expect(numberColor('2026-09-13'), Colors.red);
    expect(numberColor('2026-09-14'), Colors.black);

    for (final (date, color) in [
      ('2026-09-12', WeatherCareTheme.primary),
      ('2026-09-13', Colors.red),
      ('2026-09-14', Colors.black),
    ]) {
      final item = find.byKey(ValueKey('week-calendar-$date'));
      await tester.ensureVisible(item);
      await tester.tap(item);
      await tester.pumpAndSettle();
      expect(find.byKey(ValueKey('week-unavailable-$date')), findsOneWidget);
      expect(
          tester
              .widget<Text>(find.byKey(const ValueKey('week-selected-date')))
              .style
              ?.color,
          color);
    }
  });

  testWidgets('월·연도 경계와 다크 모드에서도 한 행을 유지하고 오늘로 복귀한다', (tester) async {
    await tester.binding.setSurfaceSize(const Size(320, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await _pump(tester, [],
        textScale: 2,
        now: () => DateTime.parse('2026-12-31T01:00:00Z'),
        theme: WeatherCareTheme.dark());
    final calendar =
        tester.getRect(find.byKey(const ValueKey('week-calendar')));
    final today = tester.getRect(find.byKey(const ValueKey('week-go-today')));
    expect(today.right, lessThanOrEqualTo(calendar.right));
    expect(today.center.dy, closeTo(calendar.center.dy, 0.1));
    expect(
        tester
            .widget<Text>(
                find.byKey(const ValueKey('week-calendar-number-2027-01-01')))
            .style
            ?.color,
        WeatherCarePalette.dark.textPrimary);
    final nextYear = find.byKey(const ValueKey('week-calendar-2027-01-01'));
    await tester.ensureVisible(nextYear);
    await tester.tap(nextYear);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-unavailable-2027-01-01')),
        findsOneWidget);
    final button = find.byKey(const ValueKey('week-go-today'));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-unavailable-2026-12-31')),
        findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('시간 자료가 없으면 기존 일별 칩만 표시한다', (tester) async {
    await _pump(tester, [
      WeeklyForecastItem.fromJson({
        'forecastDate': '2026-09-10',
        'weatherLabel': '맑음',
        'averageHumidity': 63,
        'recommendations': [],
      })
    ]);
    expect(find.textContaining('습도 쾌적'), findsOneWidget);
    expect(find.text('시간별 예보'), findsNothing);
  });

  testWidgets('당일 시간 자료가 있으면 카드 칩 아래에 받은 시각만 표시한다', (tester) async {
    await _pump(
      tester,
      [
        WeeklyForecastItem.fromJson({
          'forecastDate': '2026-09-10',
          'weatherLabel': '맑음',
          'averageHumidity': 63,
          'recommendations': [],
        })
      ],
      timelineHourly: [
        _hourly('2026-09-10', '10'),
        _hourly('2026-09-10', '11'),
      ],
    );
    final section =
        find.byKey(const ValueKey('week-2026-09-10-hourly-timeline-section'));
    expect(section, findsOneWidget);
    expect(find.textContaining('습도 쾌적'), findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('10시')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('11시')),
        findsOneWidget);
    expect(
        find.descendant(of: section, matching: find.text('12시')), findsNothing);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-weather')),
        findsOneWidget);
  });

  testWidgets('시간별 예보는 준비물 아래에 표시한다', (tester) async {
    await _pump(tester, [
      WeeklyForecastItem.fromJson({
        'forecastDate': '2026-09-10',
        'weatherLabel': '비',
        'recommendations': [
          {'type': 'UMBRELLA', 'recommended': true},
        ],
      }),
    ], timelineHourly: [
      _hourly('2026-09-10', '10'),
    ]);

    expect(find.text('우산'), findsOneWidget);
    expect(find.text('시간별 예보'), findsOneWidget);
    final divider =
        find.byKey(const ValueKey('week-hourly-divider-2026-09-10'));
    expect(divider, findsOneWidget);
    expect(
        tester.getTopLeft(divider).dy - tester.getRect(find.text('우산')).bottom,
        greaterThanOrEqualTo(20));
    expect(tester.getTopLeft(find.text('시간별 예보')).dy,
        greaterThan(tester.getTopLeft(divider).dy));
    expect(
      find.byKey(const ValueKey('week-2026-09-10-hourly-title-icon')),
      findsOneWidget,
    );
  });

  testWidgets('시간별 항목이 있어도 일별 칩을 함께 표시한다', (tester) async {
    final day = WeeklyForecastItem.fromJson({
      'forecastDate': '2026-09-10',
      'weatherLabel': '맑음',
      'averageHumidity': 63,
      'maximumWindSpeed': 4.2,
      'maximumUvIndex': 7,
      'snowfallAmount': 0,
      'snowfallAmountUnit': 'MM',
      'airQualityForecast': {'pm10Grade': '보통'},
      'recommendations': [],
    });
    await _pump(tester, [
      day
    ], timelineHourly: [
      const HourlyWeatherItem(
        time: '11',
        forecastDate: '2026-09-10',
        temperature: 20,
        precipitationProbability: null,
        precipitationAmount: null,
        snowExpected: false,
        snowfallAmount: 0,
        windSpeed: 2,
        humidity: 63,
        skyCondition: '맑음',
      ),
    ]);

    expect(find.textContaining('습도 쾌적'), findsOneWidget);
    expect(find.textContaining('바람 약간 강한 바람'), findsOneWidget);
    expect(find.textContaining('예상 강설량 0mm'), findsOneWidget);
    expect(find.text('강설확률 자료 없음\n예상 강설량 0mm'), findsOneWidget);
    expect(find.textContaining('자외선 높음'), findsOneWidget);
    expect(find.textContaining('대기질 보통'), findsOneWidget);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-humidity')),
        findsOneWidget);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-wind')),
        findsOneWidget);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-snowfall')),
        findsNothing);
  });

  testWidgets('지나간 시간별 강설량은 제외하고 일별 행과 자외선 칩을 표시한다', (tester) async {
    final day = WeeklyForecastItem.fromJson({
      'forecastDate': '2026-09-10',
      'weatherLabel': '맑음',
      'snowfallAmount': 0,
      'snowfallAmountUnit': 'MM',
      'maximumUvIndex': 7,
      'recommendations': [],
    });
    await _pump(tester, [
      day
    ], timelineHourly: [
      HourlyWeatherItem(
        time: '11',
        forecastDate: '2026-09-10',
        precipitationPeriod: PrecipitationPeriod(
          start: DateTime.utc(2026, 9, 10, 2),
          end: DateTime.utc(2026, 9, 10, 3),
        ),
        temperature: 20,
        precipitationProbability: null,
        precipitationAmount: null,
        snowExpected: false,
        snowfallAmount: null,
        snowfallWaterEquivalentMm: 0,
        windSpeed: null,
        uvIndex: 6,
        skyCondition: '맑음',
      ),
    ]);

    expect(find.textContaining('예상 강설량 0mm'), findsOneWidget);
    expect(find.textContaining('자외선 높음'), findsOneWidget);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-snowfall')),
        findsNothing);
    expect(find.byKey(const ValueKey('week-2026-09-10-hourly-filter-uv')),
        findsOneWidget);
  });

  testWidgets('내일 예보는 받은 시간대까지만 표시하고 다른 날짜를 섞지 않는다', (tester) async {
    await _pump(tester, [
      _day('2026-09-11')
    ], hourly: [
      _hourly('2026-09-11', '10'),
      _hourly('2026-09-11', '11'),
      _hourly('2026-09-12', '12'),
    ]);
    await _moveDays(tester, 1);
    final section =
        find.byKey(const ValueKey('week-2026-09-11-hourly-timeline-section'));
    expect(section, findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('10시')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('11시')),
        findsOneWidget);
    expect(
        find.descendant(of: section, matching: find.text('12시')), findsNothing);
  });

  testWidgets('항목별로 값이 있는 시간만 표시한다', (tester) async {
    await _pump(tester, [
      _day('2026-09-10')
    ], timelineHourly: [
      _hourly('2026-09-10', '10'),
      _hourly('2026-09-10', '11'),
      const HourlyWeatherItem(
        time: '12',
        forecastDate: '2026-09-10',
        temperature: null,
        precipitationProbability: null,
        precipitationAmount: null,
        snowExpected: null,
        snowfallAmount: null,
        windSpeed: null,
        skyCondition: null,
        uvIndex: 6,
      ),
    ]);
    final uvFilter =
        find.byKey(const ValueKey('week-2026-09-10-hourly-filter-uv'));
    await tester.ensureVisible(uvFilter);
    await tester.tap(uvFilter);
    await tester.pumpAndSettle();
    final section =
        find.byKey(const ValueKey('week-2026-09-10-hourly-timeline-section'));
    expect(
        find.descendant(of: section, matching: find.text('10시')), findsNothing);
    expect(find.descendant(of: section, matching: find.text('12시')),
        findsOneWidget);
  });

  testWidgets('오늘 자외선은 수치 구간 배경과 단계 문구를 표시한다', (tester) async {
    await _pump(tester, [
      _day('2026-09-10')
    ], timelineHourly: [
      const HourlyWeatherItem(
        time: '12',
        forecastDate: '2026-09-10',
        temperature: null,
        precipitationProbability: null,
        precipitationAmount: null,
        snowExpected: null,
        snowfallAmount: null,
        windSpeed: null,
        uvIndex: 3,
        skyCondition: null,
      ),
    ]);
    final uvFilter =
        find.byKey(const ValueKey('week-2026-09-10-hourly-filter-uv'));
    await tester.ensureVisible(uvFilter);
    await tester.tap(uvFilter);
    await tester.pumpAndSettle();
    final chart = tester
        .widget<CustomPaint>(find.byKey(const ValueKey('hourly-chart-uv')));
    final painter = chart.painter! as HourlyValueChartPainter;
    expect(painter.series.bands.length, 5);
    expect(painter.series.values.single?.lower, 3);
    await tester.ensureVisible(find.byKey(const ValueKey('uv-legend-toggle')));
    await tester.tap(find.byKey(const ValueKey('uv-legend-toggle')));
    await tester.pumpAndSettle();
    expect(
        find.descendant(
            of: find.byType(HourlyChartLegend),
            matching: find.textContaining('보통 ·')),
        findsOneWidget);
  });

  testWidgets('Week 전용 KIM 타임라인은 강수량 결측과 확률을 함께 표시한다', (tester) async {
    await _pump(tester, [
      WeeklyForecastItem.fromJson({
        'forecastDate': '2026-09-12',
        'weatherLabel': '비',
        'precipitationDetail': {
          'kind': 'HOURLY',
          'hours': [
            {
              'forecastAt': '2026-09-12T02:00:00Z',
              'probability': 30,
              'amountText': '0.42mm',
              'precipitationAmountSource': 'KMA_KIML',
            },
            {
              'forecastAt': '2026-09-12T03:00:00Z',
              'probability': 50,
              'precipitationAmountSource': 'KMA_KIML',
            },
            {
              'forecastAt': '2026-09-12T04:00:00Z',
              'precipitationAmountSource': 'KMA_KIML',
            },
          ],
        },
        'recommendations': [],
      })
    ]);
    await _moveDays(tester, 2);
    final section =
        find.byKey(const ValueKey('week-2026-09-12-hourly-timeline-section'));
    expect(section, findsOneWidget);
    expect(find.byKey(const ValueKey('week-2026-09-12-hourly-filter-weather')),
        findsNothing);
    expect(
        find.byKey(
            const ValueKey('week-2026-09-12-hourly-filter-precipitation')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('10~11시')),
        findsNothing);
    expect(find.descendant(of: section, matching: find.text('11~12시')),
        findsNothing);
    expect(find.descendant(of: section, matching: find.text('11시')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('12시')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('0.4mm')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('강수량 (KIM 국지예보)')),
        findsOneWidget);
    expect(find.descendant(of: section, matching: find.text('50%')),
        findsOneWidget);
    for (final hour in [11, 12]) {
      expect(
          tester
              .widget<Text>(find
                  .byKey(ValueKey('week-2026-09-12-kim-rain-missing-$hour')))
              .data,
          '자료 없음');
    }
  });

  testWidgets('일별 카드가 비어도 해당 날짜 시간 자료가 있으면 표시한다', (tester) async {
    await _pump(tester, [], timelineHourly: [_hourly('2026-09-10', '10')]);
    expect(find.text('시간별 예보'), findsOneWidget);
    expect(find.text('10시'), findsOneWidget);
  });

  testWidgets('온도와 날짜별 추가 자료를 값이 있는 항목만 표시한다', (tester) async {
    final day = WeeklyForecastItem.fromJson({
      'forecastDate': '2026-09-10',
      'weatherLabel': '맑음',
      'min': 18,
      'max': 27,
      'averageHumidity': 63,
      'maximumWindSpeed': 4.2,
      'maximumUvIndex': 7,
      'snowfallAmount': 0,
      'snowfallAmountUnit': 'MM',
      'airQualityForecast': {
        'pm10Grade': '보통',
        'pm25Grade': '낮음',
        'confidence': '높음',
      },
      'recommendations': [],
    });

    await _pump(tester, [day]);

    expect(find.text('최저'), findsOneWidget);
    expect(find.text('18℃'), findsOneWidget);
    expect(find.text('최고'), findsOneWidget);
    expect(find.text('27℃'), findsOneWidget);
    expect(find.textContaining('최저 18℃'), findsOneWidget);
    expect(find.textContaining('최고 27℃'), findsOneWidget);
    expect(find.textContaining('습도 쾌적'), findsOneWidget);
    expect(find.textContaining('바람 약간 강한 바람'), findsOneWidget);
    expect(find.textContaining('예상 강설량 0mm'), findsOneWidget);
    expect(find.textContaining('자외선 높음'), findsOneWidget);
    expect(find.textContaining('대기질 보통·낮음'), findsOneWidget);
    final humidityChip = tester.widget<ChoiceChip>(
      find.ancestor(
        of: find.textContaining('습도 쾌적'),
        matching: find.byType(ChoiceChip),
      ),
    );
    final humiditySpans =
        ((humidityChip.label as Text).textSpan! as TextSpan).children!;
    expect((humiditySpans[0] as TextSpan).text, '습도 ');
    expect((humiditySpans[1] as TextSpan).text, '쾌적');
    expect(humidityChip.labelStyle?.fontFamily, WeatherCareTheme.fontChosunSg);
    expect(humidityChip.labelStyle?.fontWeight, FontWeight.w400);
    expect(humiditySpans[1].style?.fontWeight, FontWeight.w700);
    expect(humidityChip.elevation, 2);
    expect(humidityChip.side?.width, 1.2);
    expect(find.byIcon(Icons.touch_app_outlined), findsNothing);
    await tester.scrollUntilVisible(find.textContaining('습도 쾌적'), 250);
    await tester.tap(find.textContaining('습도 쾌적'));
    await tester.pumpAndSettle();
    expect(find.text('평균 습도 63%'), findsOneWidget);
    await tester.tap(find.text('닫기'));
    await tester.pumpAndSettle();
    for (final (label, value) in [
      ('바람 약간 강한 바람', '최대 풍속 4.2m/s'),
      ('자외선 높음', '자외선지수 최고 7'),
    ]) {
      await tester.ensureVisible(find.textContaining(label));
      await tester.tap(find.textContaining(label));
      await tester.pumpAndSettle();
      expect(find.text(value), findsOneWidget);
      await tester.tap(find.text('닫기'));
      await tester.pumpAndSettle();
    }
    await tester.ensureVisible(find.textContaining('대기질 보통·낮음'));
    await tester.tap(find.textContaining('대기질 보통·낮음'));
    await tester.pumpAndSettle();
    expect(find.textContaining('농도 수치는 주간 예보에서 제공되지 않아요'), findsOneWidget);
    await tester.tap(find.text('닫기'));
    await tester.pumpAndSettle();
    expect(find.textContaining('오존'), findsNothing);
  });

  testWidgets('자정에는 자료를 다시 받지 않아도 오늘 배지가 바뀐다', (tester) async {
    var now = DateTime.parse('2026-09-10T14:59:59Z');
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')],
        now: () => now);
    expect(find.byKey(const ValueKey('week-today-2026-09-10')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-past-2026-09-10')), findsNothing);
    now = now.add(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(find.byKey(const ValueKey('week-past-2026-09-10')), findsNothing);
    expect(find.byKey(const ValueKey('week-today-2026-09-11')), findsOneWidget);
    await _moveDays(tester, -1);
    expect(find.byKey(const ValueKey('week-past-2026-09-10')), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('백그라운드 복귀 시 날짜를 다시 확인한다', (tester) async {
    var now = DateTime.parse('2026-09-10T01:00:00Z');
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')],
        now: () => now);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    now = now.add(const Duration(days: 1));
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(find.byKey(const ValueKey('week-past-2026-09-10')), findsNothing);
    expect(find.byKey(const ValueKey('week-past-2026-09-11')), findsNothing);
    expect(find.byKey(const ValueKey('week-today-2026-09-11')), findsOneWidget);
    await _moveDays(tester, -1);
    expect(find.byKey(const ValueKey('week-past-2026-09-10')), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('자정에 미래 날짜 선택은 유지하고 기간만 하루 이동한다', (tester) async {
    var now = DateTime.parse('2026-09-12T14:59:59Z');
    await _pump(tester, [_day('2026-09-14')], now: () => now);
    await _moveDays(tester, 2);
    now = now.add(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('9월 14일 (월)'), findsOneWidget);
    expect(find.text('9월 13일~9월 19일'), findsOneWidget);
    await _moveDays(tester, -1);
    expect(find.byKey(const ValueKey('week-today-2026-09-13')), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('날짜 카드는 한 장씩 버튼과 스와이프로 넘긴다', (tester) async {
    await _pump(tester, [_day('2026-09-10'), _day('2026-09-11')]);
    final cardRect =
        tester.getRect(find.byKey(const ValueKey('week-day-2026-09-10')));
    final dateRect =
        tester.getRect(find.byKey(const ValueKey('week-selected-date')));
    final previousRect =
        tester.getRect(find.byKey(const ValueKey('week-previous-day')));
    final nextRect =
        tester.getRect(find.byKey(const ValueKey('week-next-day')));
    expect(previousRect.width, 32);
    expect(nextRect.width, 32);
    expect(previousRect.right, lessThan(dateRect.left));
    expect(nextRect.left, greaterThan(dateRect.right));
    expect(previousRect.center.dy, closeTo(dateRect.center.dy, 1));
    expect(nextRect.center.dy, closeTo(dateRect.center.dy, 1));
    expect(previousRect.bottom, lessThan(cardRect.top));
    expect(nextRect.bottom, lessThan(cardRect.top));
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsOneWidget);
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsNothing);
    await _moveDays(tester, 1);
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsNothing);
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    expect(
        tester
            .widget<Text>(find.byKey(const ValueKey('week-selected-date')))
            .data,
        '9월 11일 (금)');
    await tester.drag(find.byKey(const ValueKey('week-day-swipe-area')),
        const Offset(180, 0));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-10')), findsOneWidget);
    await tester.drag(find.byKey(const ValueKey('week-day-swipe-area')),
        const Offset(-180, 0));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('week-day-2026-09-11')), findsOneWidget);
    await _moveDays(tester, -1);
    await _moveDays(tester, -4);
    expect(
        tester
            .widget<IconButton>(find.byKey(const ValueKey('week-previous-day')))
            .onPressed,
        isNull);
    await _moveDays(tester, 6);
    expect(
        tester
            .widget<IconButton>(find.byKey(const ValueKey('week-next-day')))
            .onPressed,
        isNull);
  });

  testWidgets('좁은 화면·2배 글씨에서도 날짜·범위·준비물이 넘치지 않는다', (tester) async {
    await tester.binding.setSurfaceSize(const Size(320, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final weekly = WeeklyWeatherResponse.fromJson({
      'days': [
        {
          'forecastDate': '2026-12-31',
          'weatherLabel': '비와 눈',
          'min': '-15',
          'max': '-5',
          'averageHumidity': 63,
          'maximumWindSpeed': 4.2,
          'maximumUvIndex': 7,
          'snowfallAmount': 1,
          'airQualityForecast': {
            'pm10Grade': '보통',
            'pm25Grade': '낮음',
            'ozoneGrade': '높음',
          },
          'recommendations': [
            {'type': 'HEAVY_SNOW_CAUTION', 'recommended': true},
            {'type': 'UMBRELLA', 'recommended': true},
            {'type': 'OUTERWEAR', 'recommended': true},
          ],
        },
        {'forecastDate': '2027-01-01', 'weatherLabel': '맑음'}
      ],
    });
    await _pump(
      tester,
      weekly.days,
      textScale: 2,
      now: () => DateTime.parse('2026-12-31T01:00:00Z'),
      timelineHourly: [_hourly('2026-12-31', '10')],
    );
    expect(find.text('12월 31일 (목)'), findsOneWidget);
    expect(find.text('많은 눈 대비'), findsOneWidget);
    expect(tester.widget<Text>(find.text('많은 눈 대비')).style?.fontSize, 10);
    expect(tester.takeException(), isNull);
  });
}

WeeklyForecastItem _day(
  String? date, {
  String? forecastSource,
}) =>
    WeeklyForecastItem(
      date: '금',
      forecastDate: date,
      weatherLabel: '비',
      min: 20,
      max: 25,
      forecastSource: forecastSource,
      recommendations: const [],
    );

HourlyWeatherItem _hourly(String date, String hour) => HourlyWeatherItem(
      time: hour,
      forecastDate: date,
      temperature: 20,
      precipitationProbability: 30,
      precipitationAmount: 1,
      snowExpected: false,
      snowfallAmount: 0,
      windSpeed: 2,
      skyCondition: '맑음',
    );

Future<void> _moveDays(WidgetTester tester, int count) async {
  final key = ValueKey(count < 0 ? 'week-previous-day' : 'week-next-day');
  for (var index = 0; index < count.abs(); index++) {
    final arrow = find.byKey(key);
    await tester.ensureVisible(arrow);
    await tester.tap(arrow);
    await tester.pumpAndSettle();
  }
}

Future<void> _pump(
  WidgetTester tester,
  List<WeeklyForecastItem> days, {
  DateTime Function()? now,
  double textScale = 1,
  bool disableAnimations = false,
  Widget? advertisement,
  List<HourlyWeatherItem> hourly = const [],
  List<HourlyWeatherItem> timelineHourly = const [],
  ThemeData? theme,
}) async {
  addTearDown(() => tester.pumpWidget(const SizedBox.shrink()));
  await tester.pumpWidget(MaterialApp(
    theme:
        (theme ?? ThemeData()).copyWith(splashFactory: NoSplash.splashFactory),
    home: MediaQuery(
      data: MediaQueryData(
          textScaler: TextScaler.linear(textScale),
          disableAnimations: disableAnimations),
      child: Scaffold(
          body: WeekTab(
        weekly: WeeklyWeatherResponse(days: days),
        serverFeaturesAvailable: true,
        now: now ?? () => DateTime.parse('2026-09-10T01:00:00Z'),
        onRefresh: () async {},
        advertisement: advertisement,
        hourly: hourly,
        timelineHourly: timelineHourly,
      )),
    ),
  ));
}
