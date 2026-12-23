"""
Web版で、画面(JavaScript)とPythonのロジックをつなぐ窓口。

ブラウザの中のPython(Pyodide)で動き、画面側のworker.jsから呼ばれる。
受け取りも返しもJSON文字列にしている。項や答えの数値はすべて文字列にして返す
(JSの普通の数値は16桁前後で丸められ、20桁以上の問題を正しく扱えないため)。

前半は作問の速さと読み上げを確かめるための関数(一部はアプリ本体でも使う)。
後半はアプリ本体(index.html)用で、作問と記録・設定・読み上げを扱う。
作問・読みの変換・速度補正の計算・記録の保存は、既存のファイル(problem_generator.py・
number_reading.py・speech_engine.py・records_store.py・app_settings.py)をそのまま使い、
ここでは呼び出しと変換だけを行う。声を出すのは画面側(ブラウザの読み上げ機能)。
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
    problem_generator._carry_scale_cache.clear()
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


def measured_voices():
    """速さの表を測ってある声のID(画面の「名前|言語」)の一覧"""
    return json.dumps(sorted(speech_engine.get_calibration_state()["rate_curves"].keys()),ensure_ascii=False)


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


#==============================
# アプリ本体: 作問と記録
#==============================
#Web版の画面(index.html・app.js)から呼ばれる。記録の保存・読み込みは
#records_store.pyをそのまま使う。保存先のフォルダ(records/)は、ブラウザ内の
#保存領域(IndexedDB)につながっているので、ページを閉じても残る(py-boot.js参照)。

import os
from datetime import datetime

import condition_rows
import records_store
import records_search
import app_settings
import favorites_store
import export_state
import import_check
import problem_metrics
import problem_scales

#書き出したバックアップファイルの目印と版
BACKUP_FORMAT="ygen-backup"
BACKUP_FORMAT_VERSION=1

def _record_path(record_id):
    """画面から受け取った記録のID(ファイル名)を、records/内のパスにする。
    ほかのフォルダを指すような名前は受け付けない。"""
    if (not record_id or "/" in record_id or "\\" in record_id
            or record_id.startswith(".") or not record_id.endswith(".json")):
        raise ValueError("記録の指定が正しくありません")
    return os.path.join(records_store.RECORDS_DIR,record_id)


def _row_view(row):
    """作問条件の1行を、画面に渡せる形にする。conditionsは、既定から変えた条件の短い説明。"""
    return {
        "MIN":row.get("MIN"),"MAX":row.get("MAX"),"UNIT":row.get("UNIT"),"NUM":row.get("NUM"),
        "modes":condition_rows.modes_of(row),
        "conditions":records_store.describe_conditions(row),
        "digit_scale":problem_scales.digit_scale(row),
    }


def _item_view(item):
    """記録の1問(item)を、画面に渡せる形にする(数値は文字列)。
    rowは何番目の条件か(0から)、modeはその問題の計算モード。
    digit_countsは、項に出てくる0〜9の回数(答えは数えない)。carryは繰り上がり・繰り下がりの回数で、
    beadの10と「5と10」の合計(前の数え方で保存した記録でも、いまの数え方の値になるように、毎回測る)。
    beadは、玉の動きで数える指標(problem_metrics.analyze_bead_moves。記録には保存せず、毎回項から測る)。"""
    terms=item["terms"]
    answer=item["answer"]
    metrics=item.get("metrics") or {}
    digit_counts=metrics.get("digit_counts")
    #回数がない・数でない記録(検査を入れる前に読み込んだものなど)は、項から数え直す
    if not (isinstance(digit_counts,dict) and all(type(digit_counts.get(str(digit))) is int for digit in range(10))):
        digit_counts=problem_metrics.analyze_problem(terms,count_carries=False)["digit_counts"]
    bead=problem_metrics.analyze_bead_moves(terms)
    return {
        "row":item.get("row",0),
        "mode":item.get("sub"),
        "terms":[str(term) for term in terms],
        "answer":str(answer),
        "digit_counts":[digit_counts[str(digit)] for digit in range(10)],
        "carry":sum(bead[side][kind] for side in ("add","sub") for kind in ("ten","combo")),
        "bead":bead,
        "relaxed":[problem_generator.RELAX_LABELS.get(name,name) for name in item.get("relaxed",[])],
        "memo":item.get("memo") or "",
        "playback_time":item.get("playback_time"),
    }


def _favorite_numbers(record_id):
    """この記録のうち、お気に入りに登録済みの問題番号(1から)の集まり"""
    return {
        favorite["source"].get("problem_number")
        for favorite in favorites_store._read_all()["favorites"]
        if favorite["source"].get("record_id")==record_id
    }


def _record_view(filepath):
    """記録1件を読み込み、画面に渡せる形にする。
    kindは"record"(記録)か"favorite"(お気に入り。_favorite_view()を参照)。"""
    record=records_store.load_full_record(filepath)
    record_id=os.path.basename(filepath)
    favorite_numbers=_favorite_numbers(record_id)
    problems=[]
    for index,item in enumerate(record["items"]):
        view=_item_view(item)
        view["favorite"]=(index+1) in favorite_numbers
        problems.append(view)
    return {
        "kind":"record",
        "record_id":record_id,
        "favorite_id":None,
        "display_name":record.get("display_name",""),
        "rows":[_row_view(row) for row in record["rows"]],
        "tags":list(record.get("tags",[])),
        "problems":problems,
        "carry_scales":_known_carry_scales(record),
    }


def _carry_scale_id(item):
    """繰り上がりの目盛りの見分け方(画面と共通): 「何番目の行:計算モード」"""
    return f"{item.get('row',0)}:{item.get('sub')}"


def _known_carry_scales(record):
    """繰り上がりの目盛りのうち、もう測ってあるもの({見分け方: 目盛り})。
    ここに入っていないものは、画面に問題を出したあとでmeasure_carry_scale()を呼んで測る
    (1つに1秒ほどかかり、先に測ると問題がなかなか出ないため)。"""
    scales={}
    for item in record["items"]:
        scale_id=_carry_scale_id(item)
        if scale_id in scales:
            continue
        config=records_store.item_config(record,item)
        if problem_scales.is_carry_scale_known(config):
            scales[scale_id]=problem_scales.carry_scale(config)
    return scales


def measure_carry_scale(kind,item_id,problem_index):
    """記録(またはお気に入り)の1問の条件で、繰り上がりの目盛りを測って返す。結果は覚えておく。"""
    if kind=="favorite":
        config=favorites_store.get_favorite(item_id)["config"]
    else:
        record=records_store.load_full_record(_record_path(item_id))
        config=records_store.item_config(record,record["items"][int(problem_index)])
    scale=problem_scales.carry_scale(config)
    problem_scales.save_known_scales()
    return _dumps(scale)


def _favorite_view(favorite):
    """お気に入り1件を、記録と同じ形(1問だけの記録)にする。
    メモ・再生時間は、元の記録ではなくお気に入りのコピーに保存する。"""
    view=_item_view({**favorite["item"],"row":0,"sub":favorite["config"].get("SUB")})
    view["favorite"]=True
    return {
        "kind":"favorite",
        "record_id":None,
        "favorite_id":favorite["id"],
        "display_name":favorites_store.display_name(favorite),
        "rows":[_row_view({**favorite["config"],"NUM":1})],
        "tags":list(favorite.get("tags",[])),
        "source":dict(favorite["source"]),
        "problems":[view],
        "carry_scales":_favorite_carry_scales(favorite),
    }


def _favorite_carry_scales(favorite):
    config=favorite["config"]
    if not problem_scales.is_carry_scale_known(config):
        return {}
    return {_carry_scale_id({"sub":config.get("SUB")}):problem_scales.carry_scale(config)}


def check_tabs(tabs_json):
    """前回開いていた作成結果のタブ([{"kind","id","name"}, ...])のうち、まだあるものだけを、
    今の名前に直して返す(起動したときに1回呼ぶ)。順番とそのほかの項目はそのまま残す。"""
    tabs=[]
    for tab in json.loads(tabs_json):
        try:
            if tab["kind"]=="favorite":
                name=favorites_store.display_name(favorites_store.get_favorite(tab["id"]))
            else:
                name=records_store.load_full_record(_record_path(tab["id"])).get("display_name","")
        except (OSError,ValueError,KeyError,TypeError,LookupError):
            continue
        tabs.append({**tab,"name":name})
    return _dumps(tabs)


def _dumps(value):
    return json.dumps(value,ensure_ascii=False)


def _rows_from_json(rows_json):
    return [condition_rows.normalize_row(row) for row in json.loads(rows_json)]


def check_rows(rows_json):
    """作問条件(行の並び)を、作り始める前に調べる(errorsがあれば作れない)。"""
    errors,warnings=condition_rows.check_rows(_rows_from_json(rows_json))
    return _dumps({"errors":errors,"warnings":warnings})


def generate_and_save(rows_json,name="",tags_json="[]"):
    """条件(行の並び)のとおりに問題を作り、記録として保存して、その記録を返す。
    nameは記録の名前(空なら作った日時)、tags_jsonは付けるタグのリスト。
    notesは、制限時間内に条件を満たせず妥協した問題の知らせ。"""
    rows=_rows_from_json(rows_json)
    errors,warnings=condition_rows.check_rows(rows)
    if errors:
        return _dumps({"error":"\n".join(errors)})
    try:
        details=condition_rows.generate_rows(rows)
    except problem_generator.ProblemGenerationError as error:
        return _dumps({"error":str(error)})

    filepath=records_store.save_record(rows,details,name,json.loads(tags_json))
    export_state.mark_changed(export_state.RECORDS,os.path.basename(filepath))
    problem_scales.save_known_scales()   #「少・中・多」の指定で測った値も覚えておく

    view=_record_view(filepath)
    view["notes"]=problem_generator.build_relaxed_notes(details)
    view["warnings"]=warnings
    return _dumps(view)


def list_tags():
    """記録・お気に入りで使われているタグの一覧(作問条件のタグのボタン用)"""
    return _dumps(records_search.collect_all_tags(
        records_store.load_records(),favorites_store.load_favorites()
    ))


def describe_conditions(config_json):
    """作問条件のうち既定から変えたものを短い文字にする(画面の作問設定に出す説明用)。"""
    return records_store.describe_conditions(json.loads(config_json))


def _entry_view(entry,id_key):
    """一覧の1行ぶん。columnsは縦にそろえて出す条件、sortは並べ替えに使う値。"""
    return {
        "id":entry[id_key],
        "display_name":entry["display_name"],
        "columns":entry["columns"],
        "tags":entry["tags"],
        "created_at":entry["created_at"],
        "sort":records_search.sort_values(entry),
    }


def list_records(criteria_json):
    """記録の一覧を、条件(records_search.pyのcriteria形式)で絞り込んで返す。"""
    criteria=json.loads(criteria_json)
    all_records=records_store.load_records()
    entries=records_search.filter_records(all_records,criteria)
    return _dumps({
        "entries":[_entry_view(entry,"record_id") for entry in entries],
        "total":len(all_records),
        "filter_text":records_search.describe_criteria(criteria),
        "all_tags":records_search.collect_all_tags(all_records),
    })


def load_record(record_id):
    return _dumps(_record_view(_record_path(record_id)))


#==============================
# お気に入り
#==============================
#favorites_store.pyをそのまま使う。お気に入りは元の記録から独立したコピーで、
#元の記録を消したり名前を変えたりしても残る。メモ・再生時間もコピーの側に保存する。

def list_favorites(criteria_json):
    """お気に入りの一覧を、条件(records_search.pyのcriteria形式)で絞り込んで返す(新しい順)。"""
    criteria=json.loads(criteria_json)
    all_favorites=favorites_store.load_favorites()
    entries=records_search.filter_favorites(all_favorites,criteria)
    return _dumps({
        "entries":[_entry_view(entry,"favorite_id") for entry in entries],
        "total":len(all_favorites),
        "filter_text":records_search.describe_criteria(criteria),
        "all_tags":records_search.collect_all_tags(all_favorites),
    })


def load_favorite(favorite_id):
    return _dumps(_favorite_view(favorites_store.get_favorite(favorite_id)))


def toggle_favorite(record_id,problem_index):
    """記録の1問をお気に入りに登録する。登録済みなら外す。登録後の状態を返す。
    外したときは、元に戻すためのデータ(undo)も返す。"""
    filepath=_record_path(record_id)
    index=int(problem_index)
    favorite_id=favorites_store.find_favorite_id(filepath,index)
    if favorite_id is None:
        favorite_id=favorites_store.add_favorite(filepath,index)
        export_state.mark_changed(export_state.FAVORITES,favorite_id)
        return _dumps({"favorite":True})
    return _dumps({"favorite":False,"favorite_id":favorite_id,"undo":_remove_favorite(favorite_id)})


def _remove_favorite(favorite_id):
    """お気に入りから外し、元に戻すためのデータ(文字列)を返す。"""
    favorites=favorites_store._read_all()["favorites"]
    position=[favorite["id"] for favorite in favorites].index(favorite_id)
    favorites_store.remove_favorite(favorite_id)
    was_unexported=export_state.forget(export_state.FAVORITES,favorite_id)
    return _dumps({"favorite":favorites[position],"position":position,"unexported":was_unexported})


def _favorite_origin(favorite):
    """お気に入りの出典(画面の★の表示を合わせるのに使う)"""
    source=favorite["source"]
    return {"record_id":source.get("record_id"),"problem_number":source.get("problem_number")}


def remove_favorite(favorite_id):
    """お気に入りから外す(元の記録は変わらない)。元に戻すためのデータ(undo)と出典を返す。"""
    favorite=favorites_store.get_favorite(favorite_id)
    return _dumps({"undo":_remove_favorite(favorite_id),**_favorite_origin(favorite)})


def restore_favorite(undo_json):
    """外したお気に入りを元に戻す。undo_jsonは外したときに返したデータ。出典を返す。"""
    undo=json.loads(undo_json)
    favorite=undo["favorite"]
    favorites_store.restore_favorite(favorite,undo["position"])
    if undo["unexported"]:
        export_state.mark_changed(export_state.FAVORITES,favorite["id"])
    return _dumps(_favorite_origin(favorite))


def update_favorite_name_and_tags(favorite_id,name,tags_json):
    """お気に入りの名前とタグを変え、変えたあとの名前とタグを返す(空の名前は、元の名前に戻す)。"""
    favorites_store.update_name_and_tags(favorite_id,name,json.loads(tags_json))
    export_state.mark_changed(export_state.FAVORITES,favorite_id)
    favorite=favorites_store.get_favorite(favorite_id)
    return _dumps({"display_name":favorites_store.display_name(favorite),"tags":favorite["tags"]})


def update_favorite_memo(favorite_id,memo_text):
    favorites_store.update_favorite_memo(favorite_id,memo_text)
    export_state.mark_changed(export_state.FAVORITES,favorite_id)


def update_memo(record_id,problem_index,memo_text):
    records_store.update_memo(_record_path(record_id),int(problem_index),memo_text)
    export_state.mark_changed(export_state.RECORDS,record_id)


def update_record_name_and_tags(record_id,name,tags_json):
    """記録の名前とタグを変え、変えたあとの名前とタグを返す。"""
    filepath=_record_path(record_id)
    records_store.update_name_and_tags(filepath,name,json.loads(tags_json))
    export_state.mark_changed(export_state.RECORDS,record_id)
    record=records_store.load_full_record(filepath)
    return _dumps({"display_name":record["display_name"],"tags":record["tags"]})


def delete_record(record_id):
    """記録を消し、元に戻すためのデータ(文字列)を返す。画面側は中身を見ずに預かっておく。"""
    filepath=_record_path(record_id)
    with open(filepath,"r",encoding="utf-8") as f:
        text=f.read()
    records_store.delete_record(filepath)
    was_unexported=export_state.forget(export_state.RECORDS,record_id)
    return _dumps({"record_id":record_id,"text":text,"unexported":was_unexported})


def restore_record(undo_json):
    """消した記録を元に戻す。undo_jsonは、消したときに返したデータ。
    お気に入りの出典が記録のファイル名を指しているので、同じ名前で戻す。"""
    undo=json.loads(undo_json)
    record_id=undo["record_id"]
    records_store.restore_record(_record_path(record_id),undo["text"])
    if undo["unexported"]:
        export_state.mark_changed(export_state.RECORDS,record_id)


#==============================
# 記録の書き出し・読み込み
#==============================
#ブラウザ内の記録は、閲覧データを消すと消えてしまうため、1つのJSONファイルに
#まとめて書き出せるようにする。読み込みは、このバックアップのほか、
#Tkinter版のrecords/フォルダにある記録ファイル(1件ずつのJSON)も受け付ける。

#何を書き出すか(記録・お気に入り・設定と速さの表)は、画面で選ぶ。
#未書き出しかどうかの記録は export_state.py が行う。

def export_status():
    """書き出しの画面と「未書き出し:あり/なし」に出す件数・日時"""
    return _dumps(export_state.get_status())


def export_backup(kinds_json):
    """選んだ種類(export_state.ALL_KINDSの一部)を、1つのJSON文字列にまとめる。
    記録ファイルの中身は、書かれているままの形で入れる。
    戻り値のrevisionは、保存し終えたときにmark_exported()へ渡す。"""
    kinds=json.loads(kinds_json)
    if not kinds or not all(kind in export_state.ALL_KINDS for kind in kinds):
        raise ValueError("書き出すものの指定が正しくありません")

    revision=export_state.current_revision()
    backup={
        "format":BACKUP_FORMAT,
        "format_version":BACKUP_FORMAT_VERSION,
        "exported_at":datetime.now().isoformat(timespec="seconds"),
        "records":_records_for_backup() if export_state.RECORDS in kinds else {},
    }
    if export_state.FAVORITES in kinds:
        backup["favorites"]=favorites_store._read_all()
    if export_state.SETTINGS in kinds:
        backup["settings"]=app_settings.load_settings()
    return _dumps({"text":json.dumps(backup,ensure_ascii=False,indent=1),"revision":revision})


def mark_exported(kinds_json,revision):
    """ファイルへの保存が終わったときに呼ぶ(途中でやめたときは呼ばない)。"""
    export_state.mark_exported(json.loads(kinds_json),int(revision))


def _records_for_backup():
    records={}
    for filename in sorted(os.listdir(records_store.RECORDS_DIR)):
        if not filename.endswith(".json"):
            continue
        try:
            with open(os.path.join(records_store.RECORDS_DIR,filename),"r",encoding="utf-8") as f:
                records[filename]=json.load(f)
        except (OSError,json.JSONDecodeError):
            continue   #壊れたファイルは書き出さない
    return records


def _import_settings(saved):
    """バックアップの設定で、今の設定を置き換える。
    速さの表と補正値は声ごとに置き換え、バックアップにない声のものは残す。
    開いているタブ(result_tabs)は、今の画面のものを残す。"""
    #補正値を先に読む(おかしな値で失敗したら、何も書き換えない)
    speech_engine.load_calibration_state(saved.get(SPEECH_SETTINGS_KEY))
    settings=app_settings.load_settings()
    settings.update({key:value for key,value in saved.items() if key not in ("result_tabs",SPEECH_SETTINGS_KEY)})
    app_settings.save_settings(settings)
    save_speech_state()


def _record_signature(record):
    """同じ記録を二重に読み込まないための目印(作成日時と、全問題の項)。recordはv3の形"""
    return (record.get("created_at",""),json.dumps([item["terms"] for item in record["items"]]))


def import_files(files_json,with_settings=False):
    """読み込んだファイル([{"name":ファイル名,"text":中身}, ...])から記録を取り込む。
    すでに同じ記録がある場合は取り込まない。結果の件数と、読めなかったファイルを返す。
    with_settingsがTrueなら、ファイルに入っている設定と速さの表も読み込む。
    中身はimport_check.pyで調べ、おかしな記録・お気に入りは、その1件だけを取り込まない。
    取り込んだものは、元のファイルが手元にあるので「未書き出し」には数えない。"""
    export_state.prepare()
    existing_signatures=set()
    for filename in os.listdir(records_store.RECORDS_DIR):
        if filename.endswith(".json"):
            try:
                existing_signatures.add(
                    _record_signature(records_store.load_full_record(
                        os.path.join(records_store.RECORDS_DIR,filename)
                    ))
                )
            except Exception:
                continue   #読めない記録とは比べない

    added=0
    skipped=0
    favorites_added=0
    favorites_skipped=0
    settings_found=False
    settings_loaded=False
    errors=[]

    def import_one(record,preferred_name,label):
        nonlocal added,skipped
        try:
            record=import_check.check_record(record)
            signature=_record_signature(record)
            if signature in existing_signatures:
                skipped+=1
                return
            records_store.import_record(record,preferred_name)
            existing_signatures.add(signature)
            added+=1
        except ValueError as error:
            errors.append(f"{label}: {error}")
        except (KeyError,TypeError,AttributeError,IndexError):
            errors.append(f"{label}: 記録の形が正しくありません")

    for file in json.loads(files_json):
        name=file.get("name","")
        try:
            data=import_check.load_json(file.get("text",""))
        except ValueError:
            errors.append(f"{name}: JSONとして読めません")
            continue

        base_name=os.path.splitext(name)[0]
        if isinstance(data,dict) and data.get("format")==BACKUP_FORMAT:
            saved_records=data.get("records")
            for record_name,record in (saved_records if isinstance(saved_records,dict) else {}).items():
                import_one(record,os.path.splitext(record_name)[0],f"{name} の {record_name}")
            #お気に入り(favorites.jsonの中身)も一緒に取り込む
            saved_favorites=data.get("favorites")
            saved_favorites=saved_favorites.get("favorites") if isinstance(saved_favorites,dict) else None
            for favorite in (saved_favorites if isinstance(saved_favorites,list) else []):
                try:
                    new,old=favorites_store.import_favorites([import_check.check_favorite(favorite)])
                    favorites_added+=new
                    favorites_skipped+=old
                except ValueError as error:
                    errors.append(f"{name} のお気に入り: {error}")
            if isinstance(data.get("settings"),dict):
                settings_found=True
                if with_settings:
                    try:
                        _import_settings(data["settings"])
                        settings_loaded=True
                    except (ValueError,TypeError,OverflowError):
                        errors.append(f"{name} の設定: 設定の形が正しくありません")
        else:
            import_one(data,base_name,name)

    return _dumps({"added":added,"skipped":skipped,"errors":errors,
                   "favorites_added":favorites_added,"favorites_skipped":favorites_skipped,
                   "settings_found":settings_found,
                   "settings_loaded":settings_loaded})


#==============================
# 設定
#==============================
#Tkinter版と同じsettings.json(app_settings.py)に、同じ名前の項目で保存する。

def get_settings():
    return _dumps(app_settings.load_settings())


def save_settings(changes_json):
    """渡された項目だけを書き換えて保存する(ほかの項目はそのまま残す)。"""
    settings=app_settings.load_settings()
    settings.update(json.loads(changes_json))
    app_settings.save_settings(settings)


#==============================
# 読み上げ(アプリ本体)
#==============================
#声を出すのは画面側(ブラウザの読み上げ機能)で、ここでは次のことだけを行う。
#    読み上げる文の組み立て、速さの決定(目標秒数からの逆算)、実測からの学び直し、
#    再生時間の記録、補正値の保存
#補正値(固定分・1拍あたり・速さの表)は、Tkinter版と同じくsettings.jsonの
#"speech_calibration"に保存する。保存先はブラウザ内の保存領域なので、ページを閉じても残る。
#速さはブラウザの倍率(1.0=標準)で受け渡し、Python側では倍率×200をWPMとして扱う。

SPEECH_SETTINGS_KEY="speech_calibration"


def _reading_options_from(options):
    return _options(options.get("style",speech_engine.STYLE_MIXED),
                    options.get("kana_from_digits",speech_engine.DEFAULT_KANA_FROM_DIGITS))


def load_speech_state():
    """settings.jsonに保存した補正値を読み込み、最後に使った速さ(倍率)を返す。
    起動時に1回呼ぶ。"""
    speech_engine.load_calibration_state(app_settings.load_settings().get(SPEECH_SETTINGS_KEY))
    return _dumps({"rate":speech_engine.get_reference_rate()/speech_engine.BASE_RATE})


def save_speech_state(rate_multiplier_text=""):
    """補正値をsettings.jsonに保存する。rate_multiplier_textに倍率が入っていれば、
    「最後に使った速さ」として一緒に記録する(空なら変えない)。"""
    if rate_multiplier_text not in ("",None):
        speech_engine.set_reference_rate(int(round(_rate_to_wpm(rate_multiplier_text))))
    settings=app_settings.load_settings()
    settings[SPEECH_SETTINGS_KEY]=speech_engine.get_calibration_state()
    app_settings.save_settings(settings)


def plan_reading(terms_json,options_json):
    """1問を読み上げる準備をする。
    options: style・kana_from_digits(読ませ方)、sen_reading(千の位の1を「せん」と読ませるか)、voice_id、auto_rate(目標秒数から自動で決めるか)、
             rate(自動にしないときの倍率)、target_seconds、pause_seconds、
             answer_rate(答えを読む倍率。問題の速さとは別に決まった値を使う)
    戻り値: parts(読み上げるフレーズ。先頭は「ねがいましては」)、morae(拍数)、
            rate(使う倍率)、predicted(フレーズごとの見積もり秒数)、
            predicted_total(「願いましては」を除いた1問の見積もり秒数。間を含む)、
            answer_parts・answer_predicted(答えの読み上げのフレーズと見積もり秒数。
            答えは目標秒数・再生時間に含めないので、上の値には入れない)"""
    terms=[int(term) for term in json.loads(terms_json)]
    options=json.loads(options_json)
    reading_options=_reading_options_from(options)
    reading_options.sen_reading=bool(options.get("sen_reading",False))
    voice_id=options.get("voice_id") or None
    pause_seconds=max(0.0,float(options.get("pause_seconds",0)))

    parts=speech_engine.build_reading_parts(terms+["-",sum(terms)],reading_options)
    if options.get("auto_rate"):
        wpm=speech_engine.compute_auto_rate(
            parts[1:],float(options.get("target_seconds",30)),pause_seconds,voice_id,reading_options
        )
    else:
        wpm=_rate_to_wpm(options.get("rate",1.0))
    #最後に使った速さとして覚えておく(Tkinter版で速度の欄を書き換えたときと同じ)
    speech_engine.set_reference_rate(int(round(wpm)))

    model=speech_engine._get_timing_model(voice_id,reading_options)
    morae=[speech_engine.count_phrase_morae(part,reading_options) for part in parts]
    predicted=[model.predict_seconds(count,wpm) for count in morae]
    predicted_total=sum(predicted[1:])+pause_seconds*max(0,len(parts)-2)
    answer_parts=speech_engine.build_answer_parts(sum(terms),reading_options)
    answer_wpm=_rate_to_wpm(options.get("answer_rate",1.0))
    answer_predicted=[model.predict_seconds(speech_engine.count_phrase_morae(part,reading_options),answer_wpm)
                      for part in answer_parts]
    return _dumps({
        "parts":parts,
        "morae":morae,
        "rate":wpm/speech_engine.BASE_RATE,
        "predicted":[round(seconds,3) for seconds in predicted],
        "predicted_total":round(predicted_total,2),
        "answer_parts":answer_parts,
        "answer_predicted":[round(seconds,3) for seconds in answer_predicted],
    })


def finish_reading(kind,target_id,problem_index,elapsed_text=""):
    """1問の読み上げが終わったときに呼ぶ。最後まで読めたとき(elapsed_textに秒数が
    入っているとき)は、その問題の再生時間を書く。中断したときは空で呼び、
    再生時間は書かない(途中までの時間を、その問題の再生時間として残さないため)。
    kindは"record"(target_idは記録のID)か"favorite"(target_idはお気に入りのID)。
    どちらの場合も、学び直した補正値を保存する。"""
    if elapsed_text not in ("",None) and target_id:
        seconds=round(float(elapsed_text),2)
        if kind=="favorite":
            favorites_store.update_favorite_playback_time(target_id,seconds)
            export_state.mark_changed(export_state.FAVORITES,target_id)
        else:
            records_store.update_playback_time(_record_path(target_id),int(problem_index),seconds)
            export_state.mark_changed(export_state.RECORDS,target_id)
    save_speech_state()


def measure_rate_curve_and_save(voice_id,samples_json):
    """「この声の速さを測る」の結果から速さの表を作り、保存する。"""
    result=measure_rate_curve(voice_id,samples_json)
    if "error" not in json.loads(result):
        save_speech_state()
    return result


def _voice_calibration(voice_id):
    """1つの声の速さの表と補正値を、load_calibration_state()で戻せる形で取り出す。"""
    voice_part=speech_engine._voice_part(voice_id)
    state=speech_engine.get_calibration_state()
    return {
        "version":state["version"],
        "rate_curves":{voice:curve for voice,curve in state["rate_curves"].items() if voice==voice_part},
        "timing_models":{key:model for key,model in state["timing_models"].items()
                         if key.rsplit("|",1)[0]==voice_part},
    }


def clear_rate_curve_and_save(voice_id):
    """速さの表を消す。元に戻すためのデータ(文字列)を返す。"""
    undo=_dumps(_voice_calibration(voice_id))
    clear_rate_curve(voice_id)
    save_speech_state()
    return undo


def reset_timing_model_and_save(voice_id,style,kana_from_digits):
    """補正値を初期値に戻す。元に戻すためのデータ(文字列)を返す。"""
    undo=_dumps(_voice_calibration(voice_id))
    reset_timing_model(voice_id,style,kana_from_digits)
    save_speech_state()
    return undo


def restore_voice_calibration(undo_json):
    """上の2つの操作を元に戻す。"""
    speech_engine.load_calibration_state(json.loads(undo_json))
    save_speech_state()
