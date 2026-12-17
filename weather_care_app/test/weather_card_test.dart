import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:weather_care/features/home/tabs/main_tab.dart';
import 'package:weather_care/features/home/weather_labels.dart';
import 'package:weather_care/features/home/widgets/weather_card.dart';
import 'package:weather_care/models/weather.dart';

void main() {
  testWidgets('Today 자외선 실측의 관측소·시각과 거리를 표시한다', (tester) async {
    final current = CurrentWeather.fromJson({
      'current': {
        'uvIndex': 0.4,
        'uvStatus': 'AVAILABLE',
        'uvProvider': 'KMA_APIHUB_UV',
        'uvStationName': '서울',
        'uvObservedAt': '2026-10-15T14:10:00+09:00',
        'uvStationDistanceKm': 12.3,
      }
    });
    await _pumpCard(tester, current, showCurrentSummary: false);
    expect(find.textContaining('서울 · 14:10 관측'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('weather-metric-detail-자외선')));
    await tester.pumpAndSettle();
    expect(find.textContaining('12.3km'), findsOneWidget);
    expect(find.textContaining('10월 15일 14시 10분 관측'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Today 자외선 관측 결측을 예보나 0으로 표현하지 않는다', (tester) async {
    await _pumpCard(
        tester,
        const CurrentWeather(
            temperature: 20,
            uvProvider: 'KMA_APIHUB_UV',
            uvStatus: 'UNAVAILABLE'),
        showCurrentSummary: false);
    final metric = find.byKey(const ValueKey('weather-metric-자외선'));
    expect(find.descendant(of: metric, matching: find.text('자료 없음')),
        findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('weather-metric-detail-자외선')));
    await tester.pumpAndSettle();
    expect(find.textContaining('최근 1시간 이내'), findsOneWidget);
    expect(find.textContaining('예보값으로 대신 표시하지 않아요'), findsOneWidget);
  });

  test('Today 응답에서 꽃가루·대기정체 지표를 읽는다', () {
    final response = TodayWeatherResponse.fromJson({
      'current': {},
      'livingIndices': {
        'pollenStatus': 'AVAILABLE',
        'pollen': [
          {'species': '잡초류', 'level': '높음'}
        ],
        'airStagnation': {
          'level': '보통',
          'forecastAt': '2026-10-13T03:00:00Z',
        },
      },
    });
    expect(response.livingIndices?.pollen.single.species, '잡초류');
    expect(response.livingIndices?.airStagnationLevel, '보통');
  });

  testWidgets('Today 꽃가루·대기정체 공식 단계와 수종을 표시한다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: 20),
        showCurrentSummary: false,
        livingIndices: const TodayLivingIndices(
          pollenStatus: 'AVAILABLE',
          pollen: [
            PollenRisk(species: '참나무', level: '높음'),
            PollenRisk(species: '소나무', level: '보통')
          ],
          airStagnationLevel: '매우 높음',
        ));
    expect(find.byKey(const ValueKey('weather-metric-꽃가루')), findsOneWidget);
    expect(find.byKey(const ValueKey('weather-metric-대기정체')), findsOneWidget);
    expect(find.text('높음\n참나무'), findsOneWidget);
    expect(find.text('매우 높음'), findsOneWidget);
    await tester
        .ensureVisible(find.byKey(const ValueKey('weather-metric-detail-꽃가루')));
    await tester.tap(find.byKey(const ValueKey('weather-metric-detail-꽃가루')));
    await tester.pumpAndSettle();
    expect(find.textContaining('소나무: 보통'), findsOneWidget);
  });

  testWidgets('Today 일출·일몰을 맨 위 한 행에 두고 나머지 지표를 지정한 순서로 표시한다', (tester) async {
    tester.view.physicalSize = const Size(320, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await _pumpCard(tester, const CurrentWeather(temperature: 20),
        showCurrentSummary: false,
        scale: 2,
        sunriseAt: '2026-09-20T21:17:00Z',
        sunsetAt: '2026-09-21T09:28:00Z');
    const labels = [
      '체감온도',
      '습도',
      '자외선',
      '바람',
      '대기질',
      '대기정체',
      '가시거리',
      '꽃가루',
      '강수량',
      '적설량',
    ];
    final sun = find.byKey(const ValueKey('weather-metric-일출/일몰'));
    expect(tester.widget(sun), isA<Row>());
    expect(tester.widget<Row>(sun).mainAxisAlignment, MainAxisAlignment.center);
    expect(find.text('일출 6:17'), findsOneWidget);
    expect(find.text('일몰 18:28'), findsOneWidget);
    expect(tester.widget<Text>(find.text('일출 6:17')).style?.fontSize, 18);
    expect(find.byKey(const ValueKey('weather-metric-detail-일출/일몰')),
        findsNothing);
    expect(find.descendant(of: sun, matching: find.byType(IconButton)),
        findsNothing);
    expect(
        find.descendant(
            of: sun, matching: find.byIcon(Icons.wb_sunny_outlined)),
        findsOneWidget);
    expect(
        find.descendant(
            of: sun, matching: find.byIcon(Icons.wb_twilight_rounded)),
        findsOneWidget);
    final content = tester
        .getRect(find.descendant(of: sun, matching: find.byType(FittedBox)));
    expect(content.center.dx, closeTo(tester.getRect(sun).center.dx, .1));
    expect(tester.getCenter(find.text('일출 6:17')).dy,
        closeTo(tester.getCenter(find.text('일몰 18:28')).dy, .1));
    expect(
        tester.getBottomLeft(sun).dy,
        lessThan(tester
            .getTopLeft(find.byKey(const ValueKey('weather-metric-체감온도')))
            .dy));
    for (var i = 0; i < labels.length; i++) {
      final metric = find.byKey(ValueKey('weather-metric-${labels[i]}'));
      expect(metric, findsOneWidget);
      if (i == 0) continue;
      final previous = tester
          .getTopLeft(find.byKey(ValueKey('weather-metric-${labels[i - 1]}')));
      final current = tester.getTopLeft(metric);
      expect(
          current.dy > previous.dy ||
              (current.dy == previous.dy && current.dx > previous.dx),
          isTrue);
    }
  });

  testWidgets('Today 체감온도는 감각 표현과 숫자를 함께 표시한다', (tester) async {
    await _pumpCard(
      tester,
      const CurrentWeather(temperature: 25, apparentTemperature: 25),
      showCurrentSummary: false,
    );
    final metric = find.byKey(const ValueKey('weather-metric-체감온도'));
    expect(
      find.descendant(of: metric, matching: find.text('조금 더움\n25.0℃')),
      findsOneWidget,
    );
  });

  testWidgets('꽃가루 제공 기간 밖을 낮음으로 표시하지 않는다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: 20),
        showCurrentSummary: false,
        livingIndices: const TodayLivingIndices(
          pollenStatus: 'OUT_OF_SEASON',
          pollen: [],
        ));
    expect(find.text('제공 기간 밖'), findsOneWidget);
    expect(find.text('낮음'), findsNothing);
  });

  test('상태 표현은 각 범위의 경계에서 일관되게 바뀐다', () {
    expect(apparentTemperatureDescription(-0.1), '추운 날씨');
    expect(apparentTemperatureDescription(0), '쌀쌀한 편');
    expect(apparentTemperatureDescription(10), '선선한 편');
    expect(apparentTemperatureDescription(20), '조금 더움');
    expect(apparentTemperatureDescription(28), '더움');
    expect(apparentTemperatureDescription(33), '더위 주의');
    expect(apparentTemperatureDescription(35), '더위 경계');
    expect(apparentTemperatureDescription(38), '위험한 더위');
    expect(apparentTemperatureDescription(null), isNull);
    expect(humidityDescription(35), '약한 건조');
    expect(humidityDescription(35.1), '약한 건조');
    expect(humidityDescription(70), '습한 편');
    expect(humidityDescription(80), '매우 습함');
    expect(windDescription(3.9), '약한 바람');
    expect(windDescription(4), '약간 강한 바람');
    expect(windDescription(9), '강한 바람');
    expect(windDescription(14), '매우 강한 바람');
    expect(uvDescription(2), '낮음');
    expect(uvDescription(2.1), '보통');
    expect(uvDescription(7), '높음');
    expect(uvDescription(10.1), '위험');
    expect(ozoneDescription(0.03), '좋음');
    expect(ozoneDescription(0.0301), '보통');
    expect(ozoneDescription(0.09), '보통');
    expect(ozoneDescription(0.0901), '나쁨');
    expect(ozoneDescription(0.15), '나쁨');
    expect(ozoneDescription(0.1501), '매우 나쁨');
    expect(visibilityDescription(199), '매우 짧음');
    expect(visibilityDescription(200), '짧음');
    expect(visibilityDescription(1000), '나쁨');
    expect(visibilityDescription(10000), '좋음');
    expect(visibilityDescription(20000), '매우 좋음');
    expect(humidityDescription(null), isNull);
    expect(windDescription(null), isNull);
    expect(uvDescription(null), isNull);
    expect(visibilityDescription(null), isNull);
  });

  test('대기질 측정소명과 관측 시각을 읽고 없는 정보는 만들지 않는다', () {
    final current = CurrentWeather.fromJson({
      'current': {
        'pm10': 31,
        'airQualityStationName': ' 좌동 ',
        'airQualityObservedAt': '2026-09-10T09:00:00Z',
      },
    });
    expect(current.airQualityStationName, '좌동');
    expect(current.airQualityObservedAt, '2026-09-10T09:00:00Z');
    expect(CurrentWeather.fromJson({}).airQualityStationName, isNull);
    expect(CurrentWeather.fromJson({}).airQualityObservedAt, isNull);
  });

  testWidgets('Today 현재 적설은 0cm도 관측값으로 표시하고 출처를 설명한다', (tester) async {
    final current = CurrentWeather.fromJson({
      'current': {
        'snowDepthCm': 0,
        'snowDepthStatus': 'AVAILABLE',
        'snowDepthObservedAt': '2026-10-10T03:00:00Z',
        'snowDepthStationName': '서울',
        'snowDepthStationDistanceKm': 2.4,
      },
    });
    await _pumpCard(tester, current, showCurrentSummary: false);
    expect(find.text('쌓인 눈 없음\n0cm'), findsOneWidget);
    final detail = find.byKey(const ValueKey('weather-metric-detail-적설량'));
    await tester.ensureVisible(detail);
    await tester.tap(detail);
    await tester.pumpAndSettle();
    expect(find.textContaining('서울 관측소 · 요청 위치에서 2.4km · 10월 10일 12시 00분 관측'),
        findsOneWidget);
    expect(find.textContaining('예보 강설량은 눈을 녹였을 때의 물 양'), findsOneWidget);
  });

  testWidgets('현재 적설 결측을 0cm로 바꾸지 않는다', (tester) async {
    await _pumpCard(
        tester,
        const CurrentWeather(
            temperature: 20, snowDepthStatus: 'UNAVAILABLE', snowDepthCm: 0),
        showCurrentSummary: false);
    final metric = find.byKey(const ValueKey('weather-metric-적설량'));
    expect(find.descendant(of: metric, matching: find.text('자료 없음')),
        findsOneWidget);
    expect(find.text('0cm'), findsNothing);
  });

  testWidgets('현재 적설 양수는 새로 내릴 눈과 구분해 표시한다', (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await _pumpCard(
      tester,
      const CurrentWeather(temperature: 20, snowDepthCm: 2.5),
      showCurrentSummary: false,
      scale: 2,
    );
    expect(find.text('제법 쌓임\n2.5cm'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Today 강수량은 관측된 지난 1시간 값만 표시하고 0mm도 보존한다', (tester) async {
    final current = CurrentWeather.fromJson({
      'current': {
        'dataRole': 'OBSERVATION',
        'precipitationAmount': 0,
        'observedAt': '2026-10-14T00:00:00Z',
      },
    });
    await _pumpCard(tester, current, showCurrentSummary: false);
    final metric = find.byKey(const ValueKey('weather-metric-강수량'));
    expect(find.descendant(of: metric, matching: find.text('강수 없음\n0mm')),
        findsOneWidget);
    final detail = find.byKey(const ValueKey('weather-metric-detail-강수량'));
    await tester.ensureVisible(detail);
    await tester.tap(detail);
    await tester.pumpAndSettle();
    final currentSection =
        find.byKey(const ValueKey('weather-metric-current-강수량'));
    expect(
        find.descendant(of: currentSection, matching: find.text('강수 없음 · 0mm')),
        findsOneWidget);
    expect(find.textContaining('10월 14일 9시 00분 관측'), findsOneWidget);
    expect(find.textContaining('지금 내리는지와는 다른 정보'), findsOneWidget);
  });

  testWidgets('강수량은 비의 시간당 양을 구분하고 눈은 비로 부르지 않는다', (tester) async {
    for (final (amount, type, label) in [
      (1.0, 'RAIN', '적은 비'),
      (3.0, 'RAIN', '보통 비'),
      (15.0, 'RAIN', '많은 비'),
      (30.0, 'RAIN', '폭우'),
      (30.0, 'SNOW', '매우 많은 강수'),
    ]) {
      await _pumpCard(
        tester,
        CurrentWeather.fromJson({
          'current': {
            'temperature': 20,
            'dataRole': 'OBSERVATION',
            'precipitationAmount': amount,
            'precipitationType': type,
          },
        }),
        showCurrentSummary: false,
      );
      expect(
          find.text('$label\n${amount.toStringAsFixed(0)}mm'), findsOneWidget);
    }
  });

  testWidgets('현재 적설 깊이를 쌓인 정도로 구분한다', (tester) async {
    for (final (depth, label) in [
      (0.0, '쌓인 눈 없음'),
      (0.5, '조금 쌓임'),
      (1.0, '제법 쌓임'),
      (5.0, '많이 쌓임'),
      (20.0, '폭설'),
    ]) {
      await _pumpCard(
        tester,
        CurrentWeather(temperature: 20, snowDepthCm: depth),
        showCurrentSummary: false,
      );
      final value = depth == depth.roundToDouble()
          ? depth.toStringAsFixed(0)
          : depth.toStringAsFixed(1);
      expect(find.text('$label\n${value}cm'), findsOneWidget);
    }
  });

  testWidgets('강수 예보값과 결측을 관측 강수량으로 표시하지 않는다', (tester) async {
    for (final current in [
      const CurrentWeather(
          temperature: 20, dataRole: 'FORECAST', precipitationAmount: 3.5),
      const CurrentWeather(temperature: 20, dataRole: 'OBSERVATION'),
    ]) {
      await _pumpCard(tester, current, showCurrentSummary: false);
      final metric = find.byKey(const ValueKey('weather-metric-강수량'));
      expect(find.descendant(of: metric, matching: find.text('자료 없음')),
          findsOneWidget);
    }
  });

  testWidgets('Today 지표 팝업은 표시값과 표현 기준을 구역으로 분리한다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: 20),
        showCurrentSummary: false);
    const labels = [
      '체감온도',
      '습도',
      '자외선',
      '바람',
      '대기질',
      '대기정체',
      '가시거리',
      '꽃가루',
      '강수량',
      '적설량',
    ];
    const criteria = {
      '체감온도': '33~35℃ 미만: 더위 주의',
      '대기질': '초미세먼지 PM2.5',
      '꽃가루': '종별 낮음·보통·높음·매우 높음',
      '대기정체': '예측 단계를 그대로 표시',
      '강수량': '30mm 이상: 폭우',
      '적설량': '20cm 이상: 폭설',
    };
    for (final label in labels) {
      final detail = find.byKey(ValueKey('weather-metric-detail-$label'));
      await tester.ensureVisible(detail);
      await tester.tap(detail);
      await tester.pumpAndSettle();
      final current = find.byKey(ValueKey('weather-metric-current-$label'));
      final interpretation =
          find.byKey(ValueKey('weather-metric-interpretation-$label'));
      expect(current, findsOneWidget);
      expect(interpretation, findsOneWidget);
      if (criteria[label] case final criterion?) {
        expect(tester.widget<Text>(interpretation).data, contains(criterion));
      }
      expect(tester.getTopLeft(interpretation).dy,
          greaterThan(tester.getTopLeft(current).dy));
      await tester.tap(find.text('닫기'));
      await tester.pumpAndSettle();
    }
  });

  testWidgets('현재 대기질에 오존을 포함하고 관측 농도를 안내한다', (tester) async {
    final current = CurrentWeather.fromJson({
      'current': {'pm10': 20, 'pm25': 8, 'ozone': 0.12},
    });
    expect(current.ozone, 0.12);
    await _pumpCard(tester, current);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('weather-metric-대기질')),
        matching: find.text('나쁨'),
      ),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('weather-metric-detail-대기질')));
    await tester.pumpAndSettle();
    expect(find.textContaining('오존 0.1ppm'), findsOneWidget);
    expect(find.textContaining('공식 통합대기환경지수는 아니에요'), findsOneWidget);
  });

  for (final timestamp in [
    '2026-09-10T09:00:00Z',
    '2026-09-10T18:00:00+09:00'
  ]) {
    testWidgets('대기질 상세에 실제 측정소와 한국 관측 시각을 표시한다 ($timestamp)', (tester) async {
      await _pumpCard(
          tester,
          CurrentWeather(
            temperature: 22,
            pm10: 31,
            pm25: 12,
            airQualityStationName: '좌동',
            airQualityObservedAt: timestamp,
          ));
      for (final label in ['대기질']) {
        final detailButton =
            find.byKey(ValueKey('weather-metric-detail-$label'));
        await tester.ensureVisible(detailButton);
        await tester.tap(detailButton);
        await tester.pumpAndSettle();
        expect(
            find.textContaining('좌동 측정소 · 9월 10일 18시 00분 관측'), findsOneWidget);
        expect(find.textContaining('사용자 위치에서 직접 측정한 농도는 아니에요'), findsNothing);
        await tester.tap(find.text('닫기'));
        await tester.pumpAndSettle();
        expect(
          find.byKey(ValueKey('weather-metric-detail-content-$label')),
          findsNothing,
        );
      }
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('측정소나 관측 시각이 없으면 지역명·예보 시각으로 대체하지 않는다', (tester) async {
    await _pumpCard(
        tester,
        const CurrentWeather(
          temperature: 22,
          pm10: 31,
          forecastAt: '2026-09-10T09:00:00Z',
          airQualityObservedAt: '2026-09-10T18:00:00',
        ));
    final detailButton =
        find.byKey(const ValueKey('weather-metric-detail-대기질'));
    await tester.ensureVisible(detailButton);
    await tester.tap(detailButton);
    await tester.pumpAndSettle();
    expect(find.textContaining('측정소 정보 없음 · 관측 시각 정보 없음'), findsOneWidget);
    expect(find.textContaining('18시'), findsNothing);
  });

  test('현재 기온의 결측과 실제 0도를 구분한다', () {
    expect(CurrentWeather.fromJson({}).temperature, isNull);
    expect(
      CurrentWeather.fromJson({
        'current': {'temperature': null}
      }).temperature,
      isNull,
    );
    final zero = CurrentWeather.fromJson({
      'current': {
        'temperature': 0,
        'apparentTemperature': 0,
        'humidity': 0,
        'windSpeed': 0,
        'uvIndex': 0,
        'pm10': 0,
        'pm25': 0,
      },
    });
    expect(zero.temperature, 0);
    expect(zero.apparentTemperature, 0);
    expect(zero.humidity, 0);
    expect(zero.windSpeed, 0);
    expect(zero.uvIndex, 0);
    expect(zero.pm10, 0);
    expect(zero.pm25, 0);
  });

  testWidgets('현재 카드에는 별도 시각 문구를 표시하지 않는다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: 22));
    expect(find.text('시각 자료 없음'), findsNothing);
    expect(find.text('시'), findsNothing);
  });

  test('현재 날씨의 초단기실황 역할과 관측 시각을 보존한다', () {
    final current = CurrentWeather.fromJson({
      'current': {
        'temperature': 25.5,
        'observedAt': '2026-09-21T14:00:00+09:00',
        'dataRole': 'OBSERVATION',
        'provider': 'KMA_ULTRA_SHORT_OBSERVATION+KMA_FORECAST',
      },
    });

    expect(current.temperature, 25.5);
    expect(current.observedAt, '2026-09-21T14:00:00+09:00');
    expect(current.dataRole, 'OBSERVATION');
    expect(current.provider, 'KMA_ULTRA_SHORT_OBSERVATION+KMA_FORECAST');
  });

  test('서버의 기상청 체감온도를 우선해서 읽는다', () {
    final current = CurrentWeather.fromJson({
      'current': {
        'temperature': 25,
        'apparentTemperature': 25.1,
        'kmaApparentTemperature': 25.1,
      },
    });

    expect(current.displayedApparentTemperature, 25.1);
    expect(current.kmaApparentTemperature, 25.1);
  });

  testWidgets('초단기실황 현재 날씨는 상세에 실황 계산 근거를 표시한다', (tester) async {
    await _pumpCard(
      tester,
      const CurrentWeather(
        temperature: 25.5,
        observedAt: '2026-09-21T14:00:00+09:00',
        dataRole: 'OBSERVATION',
        provider: 'KMA_ULTRA_SHORT_OBSERVATION+KMA_FORECAST',
        apparentTemperature: 26,
        humidity: 58,
        windSpeed: 1.5,
      ),
    );

    expect(find.text('오후 2시 실황'), findsNothing);
    final detailButton = find.byKey(const ValueKey('weather-apparent-detail'));
    await tester.ensureVisible(detailButton);
    await tester.tap(detailButton);
    await tester.pumpAndSettle();
    expect(
      find.textContaining('기상청 초단기실황의 기온과 상대습도'),
      findsOneWidget,
    );
    expect(find.textContaining('예상 체감온도'), findsNothing);
  });

  testWidgets('APIHub 격자 실황의 체감 계산 근거를 구분해 표시한다', (tester) async {
    await _pumpCard(
      tester,
      const CurrentWeather(
        temperature: 25.5,
        observedAt: '2026-09-21T14:10:00+09:00',
        dataRole: 'OBSERVATION',
        provider: 'KMA_APIHUB_GRID_OBSERVATION+KMA_FORECAST',
        apparentTemperature: 26,
        humidity: 58,
        windSpeed: 1.5,
      ),
    );

    final detailButton = find.byKey(const ValueKey('weather-apparent-detail'));
    await tester.ensureVisible(detailButton);
    await tester.tap(detailButton);
    await tester.pumpAndSettle();
    expect(
      find.textContaining('기상청 10분 격자 실황의 기온과 상대습도'),
      findsOneWidget,
    );
  });

  testWidgets('Steadman 관측값은 기상청 공식값 대신 추정값으로 설명한다', (tester) async {
    await _pumpCard(
      tester,
      const CurrentWeather(
        temperature: 19,
        observedAt: '2026-10-01T09:40:00+09:00',
        dataRole: 'OBSERVATION',
        provider: 'KMA_APIHUB_GRID_OBSERVATION+KMA_FORECAST',
        apparentTemperature: 14.4,
        apparentTemperatureSource: 'APP_STEADMAN_FROM_OBSERVATION',
        humidity: 25,
        windSpeed: 3.5,
      ),
    );

    final detailButton = find.byKey(const ValueKey('weather-apparent-detail'));
    await tester.ensureVisible(detailButton);
    await tester.tap(detailButton);
    await tester.pumpAndSettle();
    expect(find.text('기온·습도·바람으로 계산한 추정 체감온도예요'), findsOneWidget);
    expect(find.textContaining('예상 추정 체감온도'), findsNothing);
    expect(find.textContaining('햇볕의 영향은 포함하지 않아요.'), findsOneWidget);
  });

  testWidgets('체감은 상단에 두고 결측인 7개 지표를 0으로 바꾸지 않는다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: null));

    expect(find.text('자료 없음'), findsNWidgets(7));
    expect(find.text('체감 자료 없음'), findsOneWidget);
    expect(find.byKey(const ValueKey('weather-metric-체감')), findsNothing);
    expect(find.text('하늘 상태 자료 없음'), findsOneWidget);
    expect(find.text('미지원'), findsNothing);
    expect(find.text('0.0℃'), findsNothing);
    for (final label in [
      '습도',
      '바람',
      '자외선',
      '대기질',
      '가시거리',
      '일출/일몰',
    ]) {
      final metric = find.byKey(ValueKey('weather-metric-$label'));
      final detailButton = find.byKey(ValueKey('weather-metric-detail-$label'));
      expect(metric, findsOneWidget);
      await tester.ensureVisible(detailButton);
      await tester.tap(detailButton);
      await tester.pumpAndSettle();
      expect(
        find.byKey(ValueKey('weather-metric-detail-content-$label')),
        findsOneWidget,
      );
      expect(find.text('대기질은 좋음 등급이에요'), findsNothing);
      await tester.tap(find.text('닫기'));
      await tester.pumpAndSettle();
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('각 지표 상세는 수준을 먼저 보여주고 설명을 아래에 둔다', (tester) async {
    final expectedLevels = {
      '체감온도': '기상청 방식으로 계산한 체감온도예요',
      '습도': '실외 습도 · 습한 편',
      '바람': '바람 · 강한 바람',
      '자외선': '자외선은 높음 단계예요',
      '대기질': '대기질은 나쁨 등급이에요',
      '가시거리': '가시거리 · 좋음',
      '일출/일몰': '오늘의 일출·일몰 시각이에요',
    };
    await _pumpCard(
      tester,
      const CurrentWeather(
        temperature: 25,
        apparentTemperature: 25,
        humidity: 72,
        windSpeed: 10,
        windDirection: 225,
        visibilityMeters: 12000,
        uvIndex: 7,
        pm25: 41,
        pm10: 91,
      ),
      sunriseAt: '2026-09-20T21:17:00Z',
      sunsetAt: '2026-09-21T09:28:00Z',
    );
    final expectedValues = {
      '습도': '습한 편\n72%',
      '바람': '강한 바람\n남서 10.0m/s',
      '자외선': '높음\n7.0',
      '대기질': '나쁨',
      '가시거리': '좋음\n12 km',
    };
    for (final entry in expectedValues.entries) {
      final value = find.descendant(
        of: find.byKey(ValueKey('weather-metric-${entry.key}')),
        matching: find.text(entry.value),
      );
      expect(value, findsOneWidget);
      final valueSpan = tester.widget<Text>(value).textSpan! as TextSpan;
      final statusSpan = entry.key == '대기질'
          ? valueSpan
          : valueSpan.children!.first as TextSpan;
      expect(statusSpan.style?.fontSize, 15);
      expect(statusSpan.style?.fontWeight, FontWeight.w800);
      if (entry.key != '대기질') {
        final numberSpan = valueSpan.children!.last as TextSpan;
        expect(numberSpan.style?.fontSize, 13);
        expect(numberSpan.style?.fontWeight, FontWeight.normal);
      }
    }
    final sunTimes = find.descendant(
      of: find.byKey(const ValueKey('weather-metric-일출/일몰')),
      matching: find.text('일출 6:17\n일몰 18:28'),
    );
    expect(sunTimes, findsOneWidget);
    final sunTimesSpan = tester.widget<Text>(sunTimes).textSpan! as TextSpan;
    expect(sunTimesSpan.style?.fontSize, 15);
    expect(sunTimesSpan.style?.fontWeight, FontWeight.w800);
    const expectedRanges = {
      '습도': '20% 이하: 매우 건조',
      '바람': '14m/s 이상: 매우 강한 바람',
      '자외선': '10 초과: 위험',
      '가시거리': '20km 이상: 매우 좋음',
    };
    for (final entry in expectedLevels.entries) {
      final button = find.byKey(entry.key == '체감온도'
          ? const ValueKey('weather-apparent-detail')
          : ValueKey('weather-metric-detail-${entry.key}'));
      await tester.ensureVisible(button);
      await tester.tap(button);
      await tester.pumpAndSettle();
      final level = find.byKey(
        ValueKey('weather-metric-level-${entry.key}'),
      );
      expect(level, findsOneWidget);
      expect(tester.widget<Text>(level).data, entry.value);
      if (expectedRanges[entry.key] case final range?) {
        expect(find.textContaining(range), findsOneWidget);
      }
      await tester.tap(find.text('닫기'));
      await tester.pumpAndSettle();
    }
    expect(tester.takeException(), isNull);
  });

  testWidgets('실제 0은 단위와 함께 표시한다', (tester) async {
    await _pumpCard(
      tester,
      const CurrentWeather(
        temperature: 0,
        apparentTemperature: 0,
        humidity: 0,
        windSpeed: 0,
        visibilityMeters: 0,
        uvIndex: 0,
        pm10: 0,
        pm25: 0,
        sky: '맑음',
      ),
      sunriseAt: '2026-09-20T21:17:00Z',
      sunsetAt: '2026-09-21T09:28:00Z',
    );
    expect(find.text('자료 없음'), findsNothing);
    expect(find.text('0.0℃'), findsOneWidget);
    expect(find.text('체감 0.0℃'), findsOneWidget);
    expect(find.text('매우 건조\n0%'), findsOneWidget);
    expect(find.text('약한 바람\n0.0m/s'), findsOneWidget);
    expect(find.text('낮음\n0.0'), findsOneWidget);
    expect(find.text('좋음'), findsOneWidget);
    expect(find.text('매우 짧음\n0 m'), findsOneWidget);
    expect(find.text('일출 6:17\n일몰 18:28'), findsOneWidget);
  });

  testWidgets('대기질은 받은 먼지 자료 중 더 나쁜 등급을 사용한다', (tester) async {
    await _pumpCard(tester, const CurrentWeather(temperature: 20, pm10: 42));
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('weather-metric-대기질')),
        matching: find.text('보통'),
      ),
      findsOneWidget,
    );
    final button = find.byKey(const ValueKey('weather-metric-detail-대기질'));
    await tester.tap(button);
    await tester.pumpAndSettle();
    expect(find.textContaining('미세먼지 42㎍/㎥'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('weather-metric-current-대기질')),
        matching: find.textContaining('초미세먼지'),
      ),
      findsNothing,
    );
  });

  for (final scale in [1.0, 2.0]) {
    testWidgets('360px에서 지표 순서와 큰 글씨를 유지한다 ($scale배)', (tester) async {
      tester.view.physicalSize = const Size(360, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await _pumpCard(
        tester,
        const CurrentWeather(
          temperature: 29,
          forecastAt: '2026-09-10T06:00:00Z',
          apparentTemperature: 32.7,
          humidity: 72,
          windSpeed: 2.8,
          windDirection: 225,
          visibilityMeters: 12000,
          uvIndex: 7,
          pm25: 41,
          pm10: 80,
          sky: '구름 많음',
        ),
        scale: scale,
        sunriseAt: '2026-09-20T21:17:00Z',
        sunsetAt: '2026-09-21T09:28:00Z',
      );
      expect(find.text('오후 3시'), findsNothing);
      expect(find.text('29.0℃'), findsOneWidget);
      expect(find.text('체감 32.7℃'), findsOneWidget);
      expect(tester.widget<Text>(find.text('구름 많음')).style?.fontSize, 14);
      final cardRight = tester.getTopRight(find.byType(WeatherInfoCard)).dx;
      final apparentRight = tester
          .getTopRight(find.byKey(const ValueKey('weather-apparent-detail')))
          .dx;
      expect(apparentRight, closeTo(cardRight - 20, 1.1));
      expect(find.text('약한 바람\n남서 2.8m/s'), findsOneWidget);
      expect(find.text('나쁨'), findsOneWidget);
      expect(find.text('좋음\n12 km'), findsOneWidget);
      expect(find.byKey(const ValueKey('weather-metric-체감')), findsNothing);
      final metricHeight = tester
          .getSize(find.byKey(const ValueKey('weather-metric-습도')))
          .height;
      for (final label in ['바람', '자외선', '대기질', '가시거리', '일출/일몰']) {
        expect(
          tester.getSize(find.byKey(ValueKey('weather-metric-$label'))).height,
          closeTo(metricHeight, 0.01),
        );
      }
      final first =
          tester.getTopLeft(find.byKey(const ValueKey('weather-metric-습도')));
      final second =
          tester.getTopLeft(find.byKey(const ValueKey('weather-metric-바람')));
      final third =
          tester.getTopLeft(find.byKey(const ValueKey('weather-metric-자외선')));
      expect(find.byKey(const ValueKey('weather-metric-건조도')), findsNothing);
      expect(second.dy, first.dy);
      expect(second.dx, greaterThan(first.dx));
      expect(third.dx, first.dx);
      expect(third.dy, greaterThan(second.dy));

      for (final label in ['바람', '대기질', '가시거리', '일출/일몰']) {
        final detailButton =
            find.byKey(ValueKey('weather-metric-detail-$label'));
        await tester.ensureVisible(detailButton);
        await tester.tap(detailButton);
        await tester.pumpAndSettle();
        final detail = find.byKey(
          ValueKey('weather-metric-detail-content-$label'),
        );
        expect(detail, findsOneWidget);
        expect(
          find.descendant(
            of: detail,
            matching: find.textContaining(switch (label) {
              '바람' => '남서 2.8m/s',
              '대기질' => '초미세먼지 41㎍/㎥',
              '가시거리' => '12 km',
              _ => '대표 좌표와 한국 날짜',
            }),
          ),
          findsWidgets,
        );
        await tester.tap(find.text('닫기'));
        await tester.pumpAndSettle();
      }
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('Main에서도 없는 예상기온을 0도로 표시하지 않는다', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: MainTab(
          today: TodayWeatherResponse(
            dataSource: 'test',
            region: const WeatherRegion(nx: 60, ny: 127, name: '서울'),
            brief: '테스트',
            current: const CurrentWeather(temperature: null),
            recommendations: const [],
            lifestyleMessages: const [],
            timeline: const [],
            hourly: const [],
          ),
          dateLabel: '9월 10일',
          mood: 'calm',
          serverFeaturesAvailable: true,
          onRefresh: () async {},
          onDetail: (_) {},
        ),
      ),
    ));
    expect(find.bySemanticsLabel(RegExp('하늘 상태 자료가 없어')), findsOneWidget);
    expect(find.textContaining('맑은 하늘'), findsNothing);
    expect(find.text('0.0℃'), findsNothing);
    await tester.dragUntilVisible(
      find.byKey(const ValueKey('main-hourly-timeline-section')),
      find.byKey(const ValueKey('main-tab')),
      const Offset(0, -300),
    );
    await tester.pumpAndSettle();
    expect(find.text('타임라인 자료가 없어 표시하기 어려워요.'), findsOneWidget);
    expect(find.text('0.0℃'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Main 요약 카드에서는 대기질 지표를 표시하지 않는다', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: MainTab(
          today: const TodayWeatherResponse(
            dataSource: 'test',
            region: WeatherRegion(nx: 60, ny: 127, name: '서울'),
            brief: '테스트',
            current: CurrentWeather(temperature: 20, ozone: 0.12),
            recommendations: [],
            lifestyleMessages: [],
            timeline: [],
            hourly: [],
          ),
          dateLabel: '9월 10일',
          mood: 'calm',
          serverFeaturesAvailable: true,
          onRefresh: () async {},
          onDetail: (_) {},
        ),
      ),
    ));
    expect(find.byKey(const ValueKey('main-top-metric-대기질')), findsNothing);
    expect(find.byKey(const ValueKey('main-current-forecast-row')),
        findsOneWidget);
  });

  testWidgets('Main 날씨 문구는 앱 재판정 없이 서버 문구를 사용한다', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: MainTab(
          today: const TodayWeatherResponse(
            dataSource: 'test',
            region: WeatherRegion(nx: 60, ny: 127, name: '서울'),
            brief: '테스트',
            current: CurrentWeather(
              temperature: 29,
              apparentTemperature: 27,
              sky: '맑음',
            ),
            recommendations: [],
            lifestyleMessages: [],
            timeline: [],
            hourly: [],
          ),
          dateLabel: '9월 16일',
          mood: 'clear',
          serverFeaturesAvailable: true,
          onRefresh: () async {},
          onDetail: (_) {},
        ),
      ),
    ));

    expect(
      find.byWidgetPredicate((widget) =>
          widget is Text && widget.semanticsLabel == '맑은 하늘이 이어지는 날씨예요.'),
      findsOneWidget,
    );
    expect(find.textContaining('실제 기온보다 2.0℃'), findsNothing);
    expect(find.textContaining('체감 상 조금 덥게'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}

Future<void> _pumpCard(
  WidgetTester tester,
  CurrentWeather current, {
  double scale = 1,
  String? sunriseAt,
  String? sunsetAt,
  bool showCurrentSummary = true,
  TodayLivingIndices? livingIndices,
}) async {
  await tester.pumpWidget(MaterialApp(
    theme: ThemeData(splashFactory: NoSplash.splashFactory),
    home: Scaffold(
      body: MediaQuery(
        data: MediaQueryData(textScaler: TextScaler.linear(scale)),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: WeatherInfoCard(
            current: current,
            livingIndices: livingIndices,
            showCurrentSummary: showCurrentSummary,
            sunriseAt: sunriseAt,
            sunsetAt: sunsetAt,
          ),
        ),
      ),
    ),
  ));
}
