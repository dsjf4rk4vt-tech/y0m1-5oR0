"""
Web版で、画面(JavaScript)とPythonのロジックをつなぐ窓口。

ブラウザの中のPython(Pyodide)で動き、画面側のworker.jsから呼ばれる。
受け取りも返しもJSON文字列にしている。項や答えの数値はすべて文字列にして返す
(JSの普通の数値は16桁前後で丸められ、20桁以上の問題を正しく扱えないため)。

試作版では、次の2つを確かめるために使う。
    1. 作問の速さ: Pyodideでも、制限時間(既定3秒)の中で問題が作れるか
    2. 読み上げ: 読ませ方の変換と速度補正(一次関数)が、ブラウザの音声でも通用するか
作問・読みの変換・速度補正の計算は、既存のファイル(problem_generator.py・
number_reading.py・speech_engine.py)をそのまま使い、ここでは呼び出しと変換だけを行う。
"""

import json
import sys
import time
import types

try:
    import speech_engine
except ImportError:
    #speech_engine.pyは、Mac・Windows用の発話のためにsubprocessを読み込む。
    #ブラウザの中では使わない機能なので、読み込めない環境では空のモジュールで代用する
    sys.modules.setdefault("subprocess",types.ModuleType("subprocess"))
    import speech_engine

import problem_generator


#==============================
# 作問
#==============================

def _detail_to_dict(detail,seconds):
    """generate_problem_details()の1問ぶんを、画面に渡せる形にする。"""
    metrics=detail["metrics"]
    return {
        "terms":[str(term) for term in detail["terms"]],
        "total":str(detail["total"]),
        "carry":metrics["carry_borrow_total"],
        "crossings":metrics["negative_crossings"],
        "negatives":metrics["negative_term_count"],
        "relaxed":[problem_generator.RELAX_LABELS[name] for name in detail["relaxed"]],
        "seconds":round(seconds,4),
    }


def _generate(config):
    """configの条件で問題を作り、1問ずつかかった時間を測る。
    繰り上がり階級の境目の計算(条件ごとに初回だけかかる)は、別に測って返す。"""
    errors,warnings=problem_generator.check_config(config)
    if errors:
        return {"error":"\n".join(errors)}

    settings=problem_generator.normalize_config(config)
    started=time.perf_counter()
    carry_band=problem_generator.get_carry_band(settings)
    band_seconds=time.perf_counter()-started

    #1問ずつ作って時間を測る。境目の計算結果は覚えてあるので、2回目以降は再計算されない
    one_problem_config=dict(config,NUM=1)
    problems=[]
    for _ in range(settings["NUM"]):
        started=time.perf_counter()
        try:
            detail=problem_generator.generate_problem_details(one_problem_config)[0]
        except problem_generator.ProblemGenerationError as error:
            return {"error":str(error)}
        problems.append(_detail_to_dict(detail,time.perf_counter()-started))

    return {
        "problems":problems,
        "warnings":warnings,
        "band_seconds":round(band_seconds,4),
        "carry_band":list(carry_band) if carry_band else None,
    }


def generate(config_json):
    return json.dumps(_generate(json.loads(config_json)),ensure_ascii=False)


#==============================
# 作問の速さの計測(ベンチマーク)
#==============================
#通常のPython(Mac)で確認済みの条件を並べ、同じ条件でブラウザ内の速さを比べる。

BENCHMARK_CASES=[
    ("加算 7〜13桁・10口",
     {"MIN":7,"MAX":13,"UNIT":10,"SUB":1,"NUM":10}),
    ("加減算 14〜15桁・10口",
     {"MIN":14,"MAX":15,"UNIT":10,"SUB":0,"NUM":10}),
    ("加減算 20桁・15口",
     {"MIN":20,"MAX":20,"UNIT":15,"SUB":0,"NUM":5}),
    ("加算 50桁・5口",
     {"MIN":50,"MAX":50,"UNIT":5,"SUB":1,"NUM":5}),
    ("加減算 5〜8桁・10口・引き算60%",
     {"MIN":5,"MAX":8,"UNIT":10,"SUB":0,"NUM":10,"NEGATIVE_RATIO":60}),
    ("マイナス算 5〜8桁・10口・正→負3回",
     {"MIN":5,"MAX":8,"UNIT":10,"SUB":-1,"NUM":5,"CROSSINGS_MIN":3,"CROSSINGS_MAX":3}),
    ("加算 5〜8桁・10口・繰り上がり多",
     {"MIN":5,"MAX":8,"UNIT":10,"SUB":1,"NUM":10,"CARRY_LEVEL":"high"}),
]


def benchmark_case_count():
    return len(BENCHMARK_CASES)


def _run_benchmark_case(index):
    label,config=BENCHMARK_CASES[index]
    #繰り上がり階級の境目の計算時間も毎回測れるよう、覚えている結果を消してから作る
    problem_generator._carry_band_cache.clear()
    result=_generate(dict(config))
    if "error" in result:
        return {"label":label,"error":result["error"]}

    seconds=[problem["seconds"] for problem in result["problems"]]
    return {
        "label":label,
        "count":len(seconds),
        "average":round(sum(seconds)/len(seconds),4),
        "max":round(max(seconds),4),
        "relaxed":sum(1 for problem in result["problems"] if problem["relaxed"]),
        "band_seconds":result["band_seconds"],
        "sample":result["problems"][0],
    }


def run_benchmark_case(index):
    return json.dumps(_run_benchmark_case(index),ensure_ascii=False)


#==============================
# 読み上げ文の組み立て
#==============================

def _options(style,kana_from_digits):
    return speech_engine.ReadingOptions(style,int(kana_from_digits))


def reading_parts(terms_json,style,kana_from_digits):
    """1問ぶんの項(文字列のリスト)から、読み上げるフレーズと、それぞれの拍数を返す。"""
    terms=[int(term) for term in json.loads(terms_json)]
    options=_options(style,kana_from_digits)
    #build_reading_parts()は従来形式([項…, 区切り線, 合計])を受け取る
    legacy_problem=terms+["-",sum(terms)]
    parts=speech_engine.build_reading_parts(legacy_problem,options)
    return json.dumps({
        "parts":parts,
        "morae":[speech_engine.count_phrase_morae(part,options) for part in parts],
    },ensure_ascii=False)


def format_number(number_text,style,kana_from_digits):
    """1つの数を、読ませ方に従って読み上げ用の文字列にする(数字の読み方の確認用)。"""
    options=_options(style,kana_from_digits)
    text=speech_engine.format_amount(int(number_text),options)
    return json.dumps({
        "text":text,
        "morae":speech_engine.count_phrase_morae(text,options),
    },ensure_ascii=False)


#==============================
# 速度補正
#==============================
#ブラウザの読み上げ機能は、速さを「1.0=標準」の倍率で指定する。
#speech_engine.pyの速度補正はWPM(標準200)で計算しているので、倍率×200をWPMとして扱う。

def _rate_to_wpm(rate_multiplier):
    return float(rate_multiplier)*speech_engine.BASE_RATE


def observe_phrase(phrase,seconds,rate_multiplier,voice_id,style,kana_from_digits):
    """1フレーズの実測を、その「音声|読ませ方」の補正値に反映し、学び直した値を返す。"""
    options=_options(style,kana_from_digits)
    speech_engine.update_calibration(
        phrase,float(seconds),_rate_to_wpm(rate_multiplier),voice_id,options
    )
    return timing_model(voice_id,style,kana_from_digits)


def timing_model(voice_id,style,kana_from_digits):
    """今の補正値(固定分・1拍あたりの秒数)と、実測を何回ぶん反映したか"""
    model=speech_engine._get_timing_model(voice_id,_options(style,kana_from_digits))
    return json.dumps({
        "fixed_seconds":round(model.fixed_seconds,4),
        "seconds_per_mora":round(model.seconds_per_mora,4),
        "weight":round(model.sums[0],2),
        "curve":_curve_for_screen(voice_id),
    })


def _curve_for_screen(voice_id):
    """速さの表を、画面向けに[[倍率, 時間係数], ...]で返す(表がなければNone)"""
    curve=speech_engine.get_rate_curve(voice_id)
    if not curve:
        return None
    return [[round(rate/speech_engine.BASE_RATE,3),round(factor,3)] for rate,factor in curve]


def measure_rate_curve(voice_id,samples_json):
    """「倍率ごとの速さを測る」の結果([[倍率, 話した秒数], ...])から、
    その声の速さの表を作って記録する。作れなければerrorを返す。"""
    samples=[(_rate_to_wpm(rate),float(seconds)) for rate,seconds in json.loads(samples_json)]
    curve=speech_engine.build_rate_curve(samples)
    if curve is None:
        return json.dumps({"error":"測った値から速さの表を作れませんでした。もう一度測ってください"},
                          ensure_ascii=False)
    speech_engine.set_rate_curve(voice_id,curve)
    return json.dumps({"curve":_curve_for_screen(voice_id)})


def clear_rate_curve(voice_id):
    """その声の速さの表を消して、反比例の前提に戻す"""
    speech_engine.set_rate_curve(voice_id,None)


def reset_timing_model(voice_id,style,kana_from_digits):
    """この「音声|読ませ方」の補正値を捨てて、初期値に戻す"""
    key=speech_engine.calibration_key(voice_id,_options(style,kana_from_digits))
    speech_engine._timing_models.pop(key,None)
    return timing_model(voice_id,style,kana_from_digits)


def predict_seconds(phrase,rate_multiplier,voice_id,style,kana_from_digits):
    """今の補正値で、このフレーズを読むのにかかる秒数を見積もる(実測と比べるため)"""
    options=_options(style,kana_from_digits)
    model=speech_engine._get_timing_model(voice_id,options)
    morae=speech_engine.count_phrase_morae(phrase,options)
    return model.predict_seconds(morae,_rate_to_wpm(rate_multiplier))


def auto_rate(parts_json,target_seconds,pause_seconds,voice_id,style,kana_from_digits):
    """目標秒数に合う速さ(倍率)を逆算する。「願いましては」(先頭)は計算に含めない。"""
    parts=json.loads(parts_json)
    wpm=speech_engine.compute_auto_rate(
        parts[1:],float(target_seconds),float(pause_seconds),
        voice_id,_options(style,kana_from_digits)
    )
    return wpm/speech_engine.BASE_RATE


def calibration_state():
    """補正値を保存できる形で取り出す(画面側がブラウザ内に保存する)"""
    return json.dumps(speech_engine.get_calibration_state(),ensure_ascii=False)


def load_calibration_state(state_json):
    try:
        speech_engine.load_calibration_state(json.loads(state_json))
    except ValueError:
        pass


def python_version():
    return sys.version.split()[0]
